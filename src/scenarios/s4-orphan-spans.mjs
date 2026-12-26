import { performance } from 'node:perf_hooks';
import { runSupervisedSubAgents } from '../runtime/guards.mjs';
import { sleep, tracedChatStep, tracedToolStep } from '../runtime/agent-engine.mjs';
import { DEFAULT_MODEL } from '../runtime/tokenizer.mjs';

/**
 * Scenario 4: Parallel Sub-Agent Timeout & Orphaned Span Leak
 *
 * Production failure reproduced:
 *   A Multi-Agent Product Research Orchestrator fans out 4 parallel sub-agents
 *   (pricing, inventory, compliance, reviews). On slow upstream requests, 1–2 sub-agents
 *   stall past the SLA deadline (24ms scaled).
 *
 * Baseline anti-pattern:
 *   Uses `Promise.race([Promise.all(workers), timeout])` with NO AbortController and NO
 *   child-span lifecycle supervision. When the race times out, the entire parent request
 *   fails with 504, while dangling sub-agents keep running in the background — leaving
 *   ORPHANED UNCLOSED spans (`gen_ai.invoke_agent`, `gen_ai.execute_tool`) in memory and
 *   corrupting Sentry/OpenTelemetry waterfalls!
 *
 * Guarded fix:
 *   runSupervisedSubAgents propagates a single AbortController deadline to every child
 *   agent and tool call, awaits deterministic `try/finally` span closure (`deadline_exceeded`),
 *   guarantees 0 orphaned spans & 0 zombie post-timeout work, and degrades gracefully when
 *   quorum (>= 2 healthy sub-agents) succeeds.
 */

export const SCENARIO_META = {
  id: 's4-orphan-spans',
  name: 'Parallel Sub-Agent Timeout & Orphaned Span Leak',
  nameZh: '并发子 Agent 超时与孤儿 Span 内存泄漏',
  agentName: 'research-orchestrator-agent',
  model: DEFAULT_MODEL,
};

export async function runScenario4Trial({ tracer, mode, trialIndex, ioScale = 1 }) {
  const start = performance.now();
  const sku = `SKU-${9000 + trialIndex}`;
  const conversationId = `conv-s4-${mode}-${trialIndex}`;
  const deadlineMs = Math.max(12, Math.round(22 * ioScale));
  // 80% of trials experience 1–2 stalled downstream sub-agents; 20% all healthy
  const stalledPattern = trialIndex % 5;

  const subSpecs = [
    { name: 'pricing-subagent', delayMs: Math.round(6 * ioScale) },
    { name: 'inventory-subagent', delayMs: Math.round(8 * ioScale) },
    {
      name: 'compliance-subagent',
      delayMs: stalledPattern < 4 ? Math.round(65 * ioScale) : Math.round(9 * ioScale),
    },
    {
      name: 'review-subagent',
      delayMs: stalledPattern < 2 ? Math.round(75 * ioScale) : Math.round(10 * ioScale),
    },
  ];

  const agentSpan = tracer.startAgentSpan({
    agentName: SCENARIO_META.agentName,
    conversationId,
    model: SCENARIO_META.model,
    attributes: {
      'agent_tracelab.scenario': SCENARIO_META.id,
      'agent_tracelab.mode': mode,
      'agent_tracelab.subagent_count': subSpecs.length,
      'agent_tracelab.deadline_ms': deadlineMs,
    },
  });

  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let toolCalls = 0;

  try {
    // Coordinator planning call
    const planChat = await tracedChatStep({
      tracer,
      parentSpan: agentSpan,
      agentName: SCENARIO_META.agentName,
      conversationId,
      model: SCENARIO_META.model,
      messages: [
        { role: 'system', content: 'Orchestrate 4 specialist sub-agents in parallel within SLA.' },
        { role: 'user', content: `Compile readiness brief for ${sku}.` },
      ],
      latencyMs: Math.round(2 * ioScale),
      produceCompletion: async () => ({
        content: `Dispatching 4 sub-agents for ${sku}`,
      }),
    });
    inputTokens += planChat.inputTokens;
    outputTokens += planChat.outputTokens;
    costUsd += planChat.costUsd;

    let taskSuccess = false;
    let orphanedAtReturn = 0;

    if (mode === 'baseline') {
      // Anti-pattern: Promise.race timeout abandons child promises + spans without AbortController!
      const childPromises = subSpecs.map(async (spec) => {
        const childSpan = tracer.startAgentSpan({
          agentName: spec.name,
          conversationId,
          model: SCENARIO_META.model,
          parent: agentSpan,
        });
        // Unref'd sleep so abandoned promises do not prevent Node process exit after benchmark
        const toolSpan = tracer.startToolSpan({
          toolName: `fetch_${spec.name.replace('-subagent', '')}`,
          agentName: spec.name,
          conversationId,
          parent: childSpan,
        });
        toolCalls += 1;
        await sleep(spec.delayMs, null, { unref: true });
        toolSpan.end('ok');
        childSpan.end('ok');
        return { name: spec.name, ok: true };
      });

      let timeoutId;
      const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error(`Orchestrator timeout (${deadlineMs}ms)`)), deadlineMs);
      });

      try {
        await Promise.race([Promise.all(childPromises), timeoutPromise]);
        taskSuccess = true;
      } catch {
        taskSuccess = false;
      } finally {
        clearTimeout(timeoutId);
      }

      // Measure REAL unclosed child spans belonging to this trace right as the parent returns!
      const leakedSpans = tracer
        .getOrphanedSpans(agentSpan.traceId)
        .filter((s) => s.spanId !== agentSpan.spanId);
      orphanedAtReturn = leakedSpans.length;
      for (const leaked of leakedSpans) {
        leaked.setAttributes({
          'agent_tracelab.orphaned_span': true,
          'agent_tracelab.orphaned_after_parent_end': true,
        });
      }

      agentSpan.setAttributes({
        'agent_tracelab.orphaned_spans': orphanedAtReturn,
        'agent_tracelab.task_success': taskSuccess,
      });
      agentSpan.end(taskSuccess ? 'ok' : 'deadline_exceeded');
    } else {
      // Guarded: AbortController deadline propagation + deterministic child span closure + quorum degradation
      const supervised = await runSupervisedSubAgents({
        tracer,
        parentSpan: agentSpan,
        conversationId,
        deadlineMs,
        minRequiredResults: 2,
        tasks: subSpecs.map((spec) => ({
          name: spec.name,
          model: SCENARIO_META.model,
          run: async (signal, childSpan) => {
            toolCalls += 1;
            const { result } = await tracedToolStep({
              tracer,
              parentSpan: childSpan,
              agentName: spec.name,
              conversationId,
              toolName: `fetch_${spec.name.replace('-subagent', '')}`,
              toolArgs: { sku },
              latencyMs: spec.delayMs,
              signal,
              execute: async () => ({ ok: true, sku, source: spec.name, score: 96 }),
            });
            return result;
          },
        })),
      });

      // Synthesize response from quorum results
      const synthChat = await tracedChatStep({
        tracer,
        parentSpan: agentSpan,
        agentName: SCENARIO_META.agentName,
        conversationId,
        model: SCENARIO_META.model,
        messages: [
          { role: 'system', content: 'Synthesize verified sub-agent findings; flag degraded branches explicitly.' },
          {
            role: 'user',
            content: JSON.stringify({
              sku,
              succeeded: supervised.succeeded.map((s) => s.name),
              abortedCount: supervised.abortedCount,
            }),
          },
        ],
        latencyMs: Math.round(2 * ioScale),
        produceCompletion: async () => ({
          content: `Readiness brief for ${sku}: ${supervised.succeeded.length}/4 sources verified (aborted: ${supervised.abortedCount}).`,
        }),
      });
      inputTokens += synthChat.inputTokens;
      outputTokens += synthChat.outputTokens;
      costUsd += synthChat.costUsd;

      orphanedAtReturn = tracer
        .getOrphanedSpans(agentSpan.traceId)
        .filter((s) => s.spanId !== agentSpan.spanId).length;

      taskSuccess = supervised.quorumMet && orphanedAtReturn === 0;
      agentSpan.setAttributes({
        'agent_tracelab.orphaned_spans': orphanedAtReturn,
        'agent_tracelab.aborted_subagents': supervised.abortedCount,
        'agent_tracelab.degraded_quorum': supervised.degraded,
        'agent_tracelab.task_success': taskSuccess,
      });
      agentSpan.end(taskSuccess ? 'ok' : 'deadline_exceeded');
    }

    return {
      scenarioId: SCENARIO_META.id,
      mode,
      traceId: agentSpan.traceId,
      conversationId,
      latencyMs: performance.now() - start,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      costUsd,
      toolCalls,
      taskSuccess,
      silentFailure: orphanedAtReturn > 0,
      duplicateSideEffect: false,
      retryLoopHit: false,
      orphanedSpans: orphanedAtReturn,
      securityBreach: false,
    };
  } catch (err) {
    agentSpan.end('internal_error', err.message);
    throw err;
  }
}
