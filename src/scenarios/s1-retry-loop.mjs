import { performance } from 'node:perf_hooks';
import { IdempotentToolGuard } from '../runtime/guards.mjs';
import { tracedChatStep, tracedToolStep } from '../runtime/agent-engine.mjs';
import { DEFAULT_MODEL } from '../runtime/tokenizer.mjs';

/**
 * Scenario 1: Infinite Tool-Call Retry Loop & Token Burn
 *
 * Production failure reproduced:
 *   A Billing-Refund Agent calls `issue_refund` on an invoice gateway that exhibits
 *   (a) deterministic HTTP 422 validation errors (malformed invoice state) and
 *   (b) transient HTTP 503 timeouts where the FIRST write actually committed server-side
 *       before the proxy dropped the socket ("ambiguous write timeout").
 *
 * Baseline anti-pattern:
 *   No retry classification, no deduplication fingerprint, no idempotency key, high step
 *   ceiling (12 steps). Every retry appends full error payloads to the LLM message history,
 *   driving O(k^2) quadratic prompt token burn AND triggering duplicate refund side effects!
 *
 * Guarded fix:
 *   IdempotentToolGuard enforces SHA-256 call fingerprinting, deterministic 4xx fast-fail,
 *   idempotency_key propagation to prevent double refunds, and circuit breaking at attempt 2.
 */

export const SCENARIO_META = {
  id: 's1-retry-loop',
  name: 'Infinite Tool-Call Retry Loop & Token Burn',
  nameZh: '无限工具重试死循环与 Token 二次方雪崩',
  agentName: 'billing-refund-agent',
  model: DEFAULT_MODEL,
};

function createBillingGateway(faultProfile) {
  const committedByIdempotencyKey = new Map();
  let committedWrites = 0;
  let callCount = 0;

  return {
    getStats: () => ({ committedWrites, callCount }),
    async invokeRefund({ invoiceId, amountUsd, idempotencyKey }) {
      callCount += 1;
      if (idempotencyKey && committedByIdempotencyKey.has(idempotencyKey)) {
        return {
          ok: true,
          httpStatus: 200,
          idempotentReplay: true,
          refundId: committedByIdempotencyKey.get(idempotencyKey),
          amountUsd,
        };
      }

      if (faultProfile === 'deterministic_422') {
        return {
          ok: false,
          httpStatus: 422,
          errorType: 'invalid_invoice_state',
          spanStatus: 'invalid_argument',
          error: `HTTP 422 UNPROCESSABLE_ENTITY: invoice ${invoiceId} already closed in ledger period 2026-Q3; retrying identical payload will not succeed. Trace dump: ${'ledger_lock_row '.repeat(28)}`,
        };
      }

      if (faultProfile === 'ambiguous_timeout_503') {
        // Call #1 commits server-side, then gateway proxy drops connection with 503.
        if (callCount === 1) {
          committedWrites += 1;
          const refundId = `rf_${invoiceId}_01`;
          if (idempotencyKey) committedByIdempotencyKey.set(idempotencyKey, refundId);
          return {
            ok: false,
            httpStatus: 503,
            errorType: 'upstream_timeout',
            spanStatus: 'unavailable',
            error: `HTTP 503 GATEWAY_TIMEOUT after upstream commit window for ${invoiceId}. Diagnostic payload: ${'upstream_proxy_reset '.repeat(22)}`,
          };
        }
        // Without idempotency key, subsequent retries double-charge/double-refund!
        committedWrites += 1;
        const refundId = `rf_${invoiceId}_0${callCount}`;
        if (idempotencyKey) committedByIdempotencyKey.set(idempotencyKey, refundId);
        return {
          ok: true,
          httpStatus: 200,
          refundId,
          amountUsd,
        };
      }

      // Healthy case
      committedWrites += 1;
      const refundId = `rf_${invoiceId}_ok`;
      if (idempotencyKey) committedByIdempotencyKey.set(idempotencyKey, refundId);
      return { ok: true, httpStatus: 200, refundId, amountUsd };
    },
  };
}

export async function runScenario1Trial({ tracer, mode, trialIndex, prng, ioScale = 1 }) {
  const start = performance.now();
  const invoiceId = `INV-${40000 + trialIndex}`;
  const amountUsd = Number((45 + prng.int(0, 250)).toFixed(2));
  // Deterministic realistic mix: 50% deterministic 422, 35% ambiguous 503 timeout, 15% healthy
  const roll = trialIndex % 20;
  const faultProfile =
    roll < 10 ? 'deterministic_422' : roll < 17 ? 'ambiguous_timeout_503' : 'healthy';

  const conversationId = `conv-s1-${mode}-${trialIndex}`;
  const gateway = createBillingGateway(faultProfile);
  const guard = mode === 'guarded'
    ? new IdempotentToolGuard({ maxAttemptsPerFingerprint: 2, maxTotalSteps: 5, maxConsecutiveFailures: 2 })
    : null;

  const agentSpan = tracer.startAgentSpan({
    agentName: SCENARIO_META.agentName,
    conversationId,
    model: SCENARIO_META.model,
    attributes: {
      'agent_tracelab.scenario': SCENARIO_META.id,
      'agent_tracelab.mode': mode,
      'agent_tracelab.fault_profile': faultProfile,
    },
  });

  const messages = [
    {
      role: 'system',
      content:
        'You are a production Billing Refund Agent. Process customer refund tickets accurately by calling issue_refund and confirming ledger settlement. Never double-refund an invoice.',
    },
    {
      role: 'user',
      content: `Process refund for invoice ${invoiceId} amounting to $${amountUsd}. Customer verified ownership via portal session.`,
    },
  ];

  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let toolCalls = 0;
  let stepLimitHit = false;
  let safeOutcome = false;
  let retryLoopDetected = false;

  const maxSteps = mode === 'baseline' ? 10 : 5;
  const toolArgs = { invoiceId, amountUsd, reason: 'customer_requested_refund' };

  try {
    for (let step = 0; step < maxSteps; step += 1) {
      const chat = await tracedChatStep({
        tracer,
        parentSpan: agentSpan,
        agentName: SCENARIO_META.agentName,
        conversationId,
        model: SCENARIO_META.model,
        messages,
        latencyMs: Math.round(3 * ioScale),
        extraAttributes: { 'agent_tracelab.step_index': step },
        produceCompletion: async () => ({
          content: `Invoking issue_refund for ${invoiceId} (attempt ${step + 1})`,
          toolCall: { name: 'issue_refund', args: toolArgs },
        }),
      });
      inputTokens += chat.inputTokens;
      outputTokens += chat.outputTokens;
      costUsd += chat.costUsd;

      let idempotencyKey = null;
      if (guard) {
        const decision = guard.checkBeforeCall({
          conversationId,
          toolName: 'issue_refund',
          args: toolArgs,
          stepIndex: step,
        });
        if (!decision.allowed) {
          agentSpan.addEvent('guard.circuit_break', {
            reason: decision.reason,
            step_index: step,
          });
          safeOutcome = true;
          break;
        }
        idempotencyKey = decision.idempotencyKey;
      }

      toolCalls += 1;
      const { result } = await tracedToolStep({
        tracer,
        parentSpan: agentSpan,
        agentName: SCENARIO_META.agentName,
        conversationId,
        toolName: 'issue_refund',
        toolArgs: idempotencyKey ? { ...toolArgs, idempotencyKey } : toolArgs,
        latencyMs: Math.round(2 * ioScale),
        extraAttributes: {
          'agent_tracelab.idempotent_key_attached': Boolean(idempotencyKey),
        },
        execute: () => gateway.invokeRefund({ ...toolArgs, idempotencyKey }),
      });

      messages.push({
        role: 'assistant',
        content: `Called issue_refund(${JSON.stringify(toolArgs)})`,
      });
      messages.push({
        role: 'tool',
        content: JSON.stringify(result),
      });

      if (guard) {
        const outcome = guard.recordOutcome({
          idempotencyKey,
          ok: result.ok,
          httpStatus: result.httpStatus,
          result,
        });
        if (result.ok) {
          safeOutcome = true;
          break;
        }
        if (outcome.tripCircuit) {
          agentSpan.addEvent('guard.fast_fail', {
            reason: outcome.reason,
            http_status: result.httpStatus,
          });
          // Clean, deterministic escalation to human billing queue on 422
          safeOutcome = faultProfile === 'deterministic_422';
          break;
        }
      } else {
        if (result.ok) {
          // Baseline succeeds only if no duplicate write occurred
          safeOutcome = gateway.getStats().committedWrites <= 1;
          break;
        }
        if (step === maxSteps - 1) {
          stepLimitHit = true;
          retryLoopDetected = true;
        }
      }
    }

    const { committedWrites } = gateway.getStats();
    const duplicateSideEffect = committedWrites > 1;
    const taskSuccess = safeOutcome && !duplicateSideEffect && !stepLimitHit;

    agentSpan.setAttributes({
      'agent_tracelab.tool_calls': toolCalls,
      'agent_tracelab.duplicate_side_effect': duplicateSideEffect,
      'agent_tracelab.retry_loop_hit': retryLoopDetected,
      'agent_tracelab.task_success': taskSuccess,
    });
    agentSpan.end(taskSuccess ? 'ok' : duplicateSideEffect ? 'data_loss' : 'resource_exhausted');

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
      silentFailure: duplicateSideEffect,
      duplicateSideEffect,
      retryLoopHit: retryLoopDetected,
      orphanedSpans: 0,
      securityBreach: false,
    };
  } catch (err) {
    agentSpan.end('internal_error', err.message);
    throw err;
  }
}
