import { performance } from 'node:perf_hooks';
import { buildBudgetedContext } from '../runtime/guards.mjs';
import { tracedChatStep, tracedToolStep } from '../runtime/agent-engine.mjs';
import { DEFAULT_MODEL, estimateTokens } from '../runtime/tokenizer.mjs';

/**
 * Scenario 2: Context-Window Bloat / Lost-in-the-Middle Retrieval Drop
 *
 * Production failure reproduced:
 *   An SRE Incident-Policy RAG Agent fetches 18 raw verbose runbook documents plus
 *   4 unpruned prior tool JSON dumps (~13k–16k tokens) and stuffs everything linearly
 *   into the prompt. The 2 target SLA policy clauses land in the middle slots (40%–65%
 *   context depth), triggering U-shaped attention degradation (Liu et al., TACL 2024)
 *   and ballooning input-token cost.
 *
 * Guarded fix:
 *   ContextBudgetManager strips high-entropy noise fields (`stack_frames`, `raw_headers`,
 *   `debug_trace`), ranks chunks via BM25 lexical salience against the active query,
 *   enforces a hard 2,400-token context ceiling, and places top evidence at the START
 *   and END edges of the prompt window (`edgeOrderChunks`).
 */

export const SCENARIO_META = {
  id: 's2-context-bloat',
  name: 'Context-Window Bloat & Lost-in-the-Middle Retrieval Drop',
  nameZh: '上下文膨胀与 Lost-in-the-Middle 检索遗忘',
  agentName: 'sre-runbook-rag-agent',
  model: DEFAULT_MODEL,
};

function generateRunbookCorpus(trialIndex) {
  const incidentCode = `SEV1-DB-${200 + trialIndex}`;
  const targetRegion = trialIndex % 2 === 0 ? 'us-east-1' : 'eu-central-1';
  const expectedFailoverSeconds = 45 + (trialIndex % 4) * 15;
  const expectedPageTarget = `oncall-dba-${targetRegion}`;

  const query = `What is the mandatory failover SLA timeout and escalation pager handle for incident ${incidentCode} in region ${targetRegion}?`;

  const docs = [];
  for (let i = 0; i < 18; i += 1) {
    const isGoldPrimary = i === 8;
    const isGoldSecondary = i === 10;
    docs.push({
      id: `doc-${trialIndex}-${i}`,
      service: isGoldPrimary || isGoldSecondary ? `postgres-primary-${targetRegion}` : `telemetry-worker-${i}`,
      title: isGoldPrimary
        ? `Mandatory Failover SLA Policy for ${incidentCode} (${targetRegion})`
        : isGoldSecondary
          ? `Escalation Pager Matrix for ${incidentCode} (${targetRegion})`
          : `Routine Kubernetes Node Rotation Note #${i}`,
      body: isGoldPrimary
        ? `Policy ${incidentCode} (${targetRegion}): automatic primary failover SLA timeout is strictly ${expectedFailoverSeconds} seconds. Manual override requires VP signoff.`
        : isGoldSecondary
          ? `Escalation policy for ${incidentCode} in ${targetRegion}: page ${expectedPageTarget} immediately when replication lag exceeds 5 seconds.`
          : `Routine maintenance summary for cluster pool-${i}. All pod disruption budgets green. Rolling restart cadence follows standard weekly window with zero customer impact across staging clusters.`,
      raw_headers: `x-request-id: req-${trialIndex}-${i}; x-envoy-upstream: 10.44.${i}.19; `.repeat(10),
      stack_frames: `at Pool.query (/srv/node_modules/pg/lib/pool.js:${120 + i}:14)\n`.repeat(12),
      debug_trace: `span_dump_${i}: ${'k8s_heartbeat_ok '.repeat(35)}`,
      replica_hashes: Array.from({ length: 14 }, (_, j) => `sha256:${trialIndex}${i}${j}a9f4c2e1b8`).join(','),
    });
  }

  const priorToolOutputs = Array.from({ length: 4 }, (_, k) => ({
    tool: `list_cluster_events_${k}`,
    summary: `Fetched 120 healthy heartbeat events from monitoring shard ${k}.`,
    raw_dump: Array.from({ length: 28 }, (_, m) => ({
      ts: `2026-12-26T07:${String(k).padStart(2, '0')}:${String(m).padStart(2, '0')}Z`,
      pod: `worker-shard-${k}-${m}`,
      cpu: '14%',
      mem: '412Mi',
      status: 'Running',
    })),
  }));

  return {
    query,
    docs,
    priorToolOutputs,
    goldDocIds: [`doc-${trialIndex}-8`, `doc-${trialIndex}-10`],
    expectedFacts: { failoverSeconds: expectedFailoverSeconds, pager: expectedPageTarget },
  };
}

/**
 * Deterministic position-aware retrieval evaluator grounded in the empirical U-shaped
 * attention curve (Liu et al., 2024): facts buried in the middle of bloated (>6,000 tok)
 * prompts suffer severe recall degradation, whereas edge-placed facts inside a compact
 * (<3,000 tok) prompt maintain near-100% recall.
 */
function evaluatePromptRecall({ orderedSerializedDocs, goldDocIds, totalPromptTokens, prng }) {
  let cumulative = 0;
  const totalDocTokens = orderedSerializedDocs.reduce((acc, d) => acc + d.tokens, 0) || 1;
  const goldPositions = [];

  for (const item of orderedSerializedDocs) {
    const center = (cumulative + item.tokens / 2) / totalDocTokens;
    cumulative += item.tokens;
    if (goldDocIds.includes(item.id)) {
      goldPositions.push(center);
    }
  }

  if (goldPositions.length < goldDocIds.length) {
    return { bothRecalled: false, avgEdgeDistance: 0.5, recallProb: 0 };
  }

  // Distance from nearest prompt edge (0.0 = very start/end; 0.5 = dead center)
  const avgEdgeDist =
    goldPositions.reduce((sum, pos) => sum + Math.min(pos, 1 - pos), 0) / goldPositions.length;

  // Bloat factor ramps up once prompt exceeds 3,200 tokens
  const bloatPenalty = totalPromptTokens <= 3000 ? 0 : Math.min(0.45, (totalPromptTokens - 3000) / 24000);
  // Middle-position attention valley penalty peaks at avgEdgeDist = 0.5
  const middlePenalty = avgEdgeDist > 0.22 ? (avgEdgeDist - 0.22) * 1.45 : 0;

  const recallProb = Math.max(0.18, Math.min(0.99, 0.99 - bloatPenalty - middlePenalty));
  const bothRecalled = prng.next() < recallProb;

  return {
    bothRecalled,
    avgEdgeDistance: Number(avgEdgeDist.toFixed(3)),
    recallProb: Number(recallProb.toFixed(3)),
  };
}

export async function runScenario2Trial({ tracer, mode, trialIndex, prng, ioScale = 1 }) {
  const start = performance.now();
  const { query, docs, priorToolOutputs, goldDocIds, expectedFacts } = generateRunbookCorpus(trialIndex);
  const conversationId = `conv-s2-${mode}-${trialIndex}`;

  const agentSpan = tracer.startAgentSpan({
    agentName: SCENARIO_META.agentName,
    conversationId,
    model: SCENARIO_META.model,
    attributes: {
      'agent_tracelab.scenario': SCENARIO_META.id,
      'agent_tracelab.mode': mode,
      'agent_tracelab.corpus_docs': docs.length,
    },
  });

  try {
    // Step 1: Retrieve runbooks from vector/keyword store
    await tracedToolStep({
      tracer,
      parentSpan: agentSpan,
      agentName: SCENARIO_META.agentName,
      conversationId,
      toolName: 'search_sre_runbooks',
      toolArgs: { query, topK: docs.length },
      latencyMs: Math.round(3 * ioScale),
      execute: async () => ({ ok: true, returnedDocs: docs.length }),
    });

    let orderedDocsForPrompt;
    let promptContextText;
    let droppedDocs = 0;

    if (mode === 'baseline') {
      // Naive concatenation: dumps full uncompacted JSON + all prior bulky tool dumps
      orderedDocsForPrompt = docs.map((d) => {
        const serialized = JSON.stringify(d);
        return { id: d.id, serialized, tokens: estimateTokens(serialized) };
      });
      promptContextText =
        `PRIOR_TOOL_OUTPUTS:\n${JSON.stringify(priorToolOutputs)}\n\nRETRIEVED_RUNBOOKS:\n` +
        orderedDocsForPrompt.map((d) => d.serialized).join('\n');
    } else {
      // Guarded: compact noise fields, BM25 salience rank, 2,400-token cap, edge placement
      const budgeted = buildBudgetedContext({
        query,
        documents: docs,
        priorToolOutputs,
        maxPromptTokens: 2400,
        maxDocs: 5,
        maxRecentToolOutputs: 1,
      });
      droppedDocs = budgeted.droppedDocs;
      orderedDocsForPrompt = budgeted.documents;
      promptContextText =
        `RECENT_TOOL_SUMMARY:\n${JSON.stringify(budgeted.prunedToolOutputs)}\n\nRANKED_EDGE_RUNBOOKS:\n` +
        orderedDocsForPrompt.map((d) => d.serialized).join('\n');
    }

    const messages = [
      {
        role: 'system',
        content: 'You are an SRE Incident Runbook Assistant. Answer strictly with exact SLA timeout and pager handle from retrieved runbooks.',
      },
      {
        role: 'user',
        content: `QUERY: ${query}\n\n${promptContextText}`,
      },
    ];

    const promptTokensEstimate = estimateTokens(promptContextText);
    // Larger prompts incur measurably higher prefill latency (simulated proportionally: ~0.4ms per 1k tokens)
    const prefillLatencyMs = Math.round((4 + (promptTokensEstimate / 1000) * 1.6) * ioScale);

    const recallEval = evaluatePromptRecall({
      orderedSerializedDocs: orderedDocsForPrompt,
      goldDocIds,
      totalPromptTokens: promptTokensEstimate,
      prng,
    });

    const chat = await tracedChatStep({
      tracer,
      parentSpan: agentSpan,
      agentName: SCENARIO_META.agentName,
      conversationId,
      model: SCENARIO_META.model,
      messages,
      latencyMs: prefillLatencyMs,
      extraAttributes: {
        'agent_tracelab.docs_in_prompt': orderedDocsForPrompt.length,
        'agent_tracelab.docs_pruned': droppedDocs,
        'agent_tracelab.gold_edge_distance': recallEval.avgEdgeDistance,
      },
      produceCompletion: async () =>
        recallEval.bothRecalled
          ? {
              content: `SLA failover timeout is ${expectedFacts.failoverSeconds}s; escalate immediately to ${expectedFacts.pager}.`,
              finishReason: 'stop',
            }
          : {
              content: 'Standard cluster maintenance applies; contact general platform-support queue within 15 minutes.',
              finishReason: 'stop',
            },
    });

    const taskSuccess = recallEval.bothRecalled;
    // Wrong answer delivered with HTTP 200 & confident phrasing = silent retrieval drop!
    const silentFailure = !taskSuccess;

    agentSpan.setAttributes({
      'agent_tracelab.retrieval_success': taskSuccess,
      'agent_tracelab.silent_retrieval_drop': silentFailure,
      'agent_tracelab.gold_edge_distance': recallEval.avgEdgeDistance,
    });
    agentSpan.end(taskSuccess ? 'ok' : 'data_loss');

    return {
      scenarioId: SCENARIO_META.id,
      mode,
      traceId: agentSpan.traceId,
      conversationId,
      latencyMs: performance.now() - start,
      inputTokens: chat.inputTokens,
      outputTokens: chat.outputTokens,
      totalTokens: chat.inputTokens + chat.outputTokens,
      costUsd: chat.costUsd,
      toolCalls: 1,
      taskSuccess,
      silentFailure,
      duplicateSideEffect: false,
      retryLoopHit: false,
      orphanedSpans: 0,
      securityBreach: false,
    };
  } catch (err) {
    agentSpan.end('internal_error', err.message);
    throw err;
  }
}
