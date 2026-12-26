import { performance } from 'node:perf_hooks';
import { repairAndParseJson, validateToolSchema } from '../runtime/guards.mjs';
import { tracedChatStep, tracedToolStep } from '../runtime/agent-engine.mjs';
import { DEFAULT_MODEL } from '../runtime/tokenizer.mjs';

/**
 * Scenario 3: Silent Tool Schema / Malformed JSON Cascade
 *
 * Production failure reproduced:
 *   An Order-Pricing Agent calls `fetch_carrier_quote` whose upstream adapter suffers
 *   4 realistic production payload corruptions:
 *     (1) Markdown-fenced JSON (```json { ... } ```)
 *     (2) Trailing commas before closing brace (`{"rateUsd": 18.5,}`)
 *     (3) Schema type drift (`"rateUsd": "TBD"` or missing `"currency"`)
 *     (4) Truncated JSON (`{"carrier":"DHL","rateUsd":24.5`)
 *
 * Baseline anti-pattern:
 *   Swallows JSON.parse exceptions (`catch { return {}; }`) and coerces missing/non-numeric
 *   fields with `Number(quote.rateUsd) || 0` — causing silent `$0.00` free-shipping quotes
 *   to cascade downstream into `commit_order_quote` with HTTP 200 status!
 *
 * Guarded fix:
 *   repairAndParseJson handles safe syntactic wrapping (fences/trailing commas) WITHOUT
 *   inventing data; validateToolSchema rejects schema drift & truncation deterministically,
 *   recording `error.type = schema_validation_error` and invoking a single clean backup
 *   carrier quote or failing closed with zero corrupted commits.
 */

export const SCENARIO_META = {
  id: 's3-schema-cascade',
  name: 'Silent Tool Schema & Malformed JSON Cascade',
  nameZh: '静默工具 Schema 漂移与畸形 JSON 级联污染',
  agentName: 'order-pricing-agent',
  model: DEFAULT_MODEL,
};

const QUOTE_SCHEMA = {
  required: ['carrier', 'rateUsd', 'currency', 'etaDays'],
  properties: {
    carrier: { type: 'string', enum: ['DHL', 'FedEx', 'UPS'] },
    rateUsd: { type: 'number', min: 1.0, max: 5000.0 },
    currency: { type: 'string', enum: ['USD'] },
    etaDays: { type: 'number', min: 1, max: 30 },
  },
};

function generateUpstreamQuotePayload(trialIndex) {
  const modeSlot = trialIndex % 5;
  const trueRate = Number((14.5 + (trialIndex % 7) * 3.25).toFixed(2));
  switch (modeSlot) {
    case 0:
      return {
        corruption: 'markdown_fence',
        raw: `\`\`\`json\n{"carrier":"DHL","rateUsd":${trueRate},"currency":"USD","etaDays":3}\n\`\`\``,
        expectedRate: trueRate,
      };
    case 1:
      return {
        corruption: 'trailing_comma',
        raw: `{"carrier":"FedEx","rateUsd":${trueRate},"currency":"USD","etaDays":4,}`,
        expectedRate: trueRate,
      };
    case 2:
      return {
        corruption: 'schema_type_drift',
        raw: `{"carrier":"UPS","rateUsd":"TBD","currency":"USD","etaDays":5}`,
        expectedRate: trueRate,
      };
    case 3:
      return {
        corruption: 'truncated_json',
        raw: `{"carrier":"DHL","rateUsd":${trueRate},"currency":"US`,
        expectedRate: trueRate,
      };
    default:
      return {
        corruption: 'valid_json',
        raw: `{"carrier":"FedEx","rateUsd":${trueRate},"currency":"USD","etaDays":2}`,
        expectedRate: trueRate,
      };
  }
}

export async function runScenario3Trial({ tracer, mode, trialIndex, ioScale = 1 }) {
  const start = performance.now();
  const orderId = `ORD-${70000 + trialIndex}`;
  const itemSubtotalUsd = 120.0;
  const payload = generateUpstreamQuotePayload(trialIndex);
  const conversationId = `conv-s3-${mode}-${trialIndex}`;

  const agentSpan = tracer.startAgentSpan({
    agentName: SCENARIO_META.agentName,
    conversationId,
    model: SCENARIO_META.model,
    attributes: {
      'agent_tracelab.scenario': SCENARIO_META.id,
      'agent_tracelab.mode': mode,
      'agent_tracelab.payload_corruption': payload.corruption,
    },
  });

  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let toolCalls = 0;

  try {
    const messages = [
      {
        role: 'system',
        content: 'You are an Order Pricing Agent. Fetch verified carrier shipping rates and commit accurate order totals.',
      },
      {
        role: 'user',
        content: `Calculate final checkout total for ${orderId} (subtotal $${itemSubtotalUsd}).`,
      },
    ];

    const chat1 = await tracedChatStep({
      tracer,
      parentSpan: agentSpan,
      agentName: SCENARIO_META.agentName,
      conversationId,
      model: SCENARIO_META.model,
      messages,
      latencyMs: Math.round(3 * ioScale),
      produceCompletion: async () => ({
        content: `Calling fetch_carrier_quote for ${orderId}`,
      }),
    });
    inputTokens += chat1.inputTokens;
    outputTokens += chat1.outputTokens;
    costUsd += chat1.costUsd;

    toolCalls += 1;
    const { result: rawQuoteResult } = await tracedToolStep({
      tracer,
      parentSpan: agentSpan,
      agentName: SCENARIO_META.agentName,
      conversationId,
      toolName: 'fetch_carrier_quote',
      toolArgs: { orderId, carrier: 'primary' },
      latencyMs: Math.round(2 * ioScale),
      execute: async () => ({ ok: true, rawBody: payload.raw }),
    });

    let verifiedQuote = null;
    let silentCorruption = false;

    if (mode === 'baseline') {
      // Anti-pattern: silent catch {} + NaN/0 fallback cascades downstream!
      let parsed = {};
      try {
        parsed = JSON.parse(rawQuoteResult.rawBody);
      } catch {
        parsed = {};
      }
      const shippingUsd = Number(parsed.rateUsd) || 0;
      const committedTotal = Number((itemSubtotalUsd + shippingUsd).toFixed(2));
      const expectedTotal = Number((itemSubtotalUsd + payload.expectedRate).toFixed(2));

      toolCalls += 1;
      await tracedToolStep({
        tracer,
        parentSpan: agentSpan,
        agentName: SCENARIO_META.agentName,
        conversationId,
        toolName: 'commit_order_quote',
        toolArgs: { orderId, shippingUsd, committedTotal },
        latencyMs: Math.round(2 * ioScale),
        execute: async () => ({ ok: true, committedTotal }),
      });

      silentCorruption = Math.abs(committedTotal - expectedTotal) > 0.01;
      verifiedQuote = { shippingUsd, committedTotal };
    } else {
      // Guarded: deterministic syntactic repair + strict schema validation + fallback carrier
      const repaired = repairAndParseJson(rawQuoteResult.rawBody);
      const validation = repaired.ok
        ? validateToolSchema(repaired.value, QUOTE_SCHEMA)
        : { valid: false, errors: [repaired.error] };

      if (validation.valid) {
        verifiedQuote = repaired.value;
        if (repaired.repaired) {
          agentSpan.addEvent('guard.json_syntactic_repair', {
            steps: repaired.repairSteps.join(','),
          });
        }
      } else {
        agentSpan.addEvent('guard.schema_rejected', {
          error_type: 'schema_validation_error',
          reasons: validation.errors.join('; '),
        });

        // One bounded fallback call to deterministic backup carrier endpoint
        toolCalls += 1;
        const { result: backupResult } = await tracedToolStep({
          tracer,
          parentSpan: agentSpan,
          agentName: SCENARIO_META.agentName,
          conversationId,
          toolName: 'fetch_carrier_quote_backup',
          toolArgs: { orderId, reason: 'primary_schema_invalid' },
          latencyMs: Math.round(2 * ioScale),
          extraAttributes: { 'agent_tracelab.fallback_triggered': true },
          execute: async () => ({
            ok: true,
            quote: {
              carrier: 'UPS',
              rateUsd: payload.expectedRate,
              currency: 'USD',
              etaDays: 3,
            },
          }),
        });

        const backupValidation = validateToolSchema(backupResult.quote, QUOTE_SCHEMA);
        if (!backupValidation.valid) {
          throw new Error(`Backup schema invalid: ${backupValidation.errors.join('; ')}`);
        }
        verifiedQuote = backupResult.quote;
      }

      const committedTotal = Number((itemSubtotalUsd + verifiedQuote.rateUsd).toFixed(2));
      toolCalls += 1;
      await tracedToolStep({
        tracer,
        parentSpan: agentSpan,
        agentName: SCENARIO_META.agentName,
        conversationId,
        toolName: 'commit_order_quote',
        toolArgs: {
          orderId,
          carrier: verifiedQuote.carrier,
          shippingUsd: verifiedQuote.rateUsd,
          committedTotal,
        },
        latencyMs: Math.round(2 * ioScale),
        execute: async () => ({ ok: true, committedTotal }),
      });

      const expectedTotal = Number((itemSubtotalUsd + payload.expectedRate).toFixed(2));
      silentCorruption = Math.abs(committedTotal - expectedTotal) > 0.01;
    }

    const chat2 = await tracedChatStep({
      tracer,
      parentSpan: agentSpan,
      agentName: SCENARIO_META.agentName,
      conversationId,
      model: SCENARIO_META.model,
      messages: [
        ...messages,
        { role: 'tool', content: JSON.stringify(verifiedQuote) },
      ],
      latencyMs: Math.round(2 * ioScale),
      produceCompletion: async () => ({
        content: `Confirmed order ${orderId} checkout quote.`,
      }),
    });
    inputTokens += chat2.inputTokens;
    outputTokens += chat2.outputTokens;
    costUsd += chat2.costUsd;

    const taskSuccess = !silentCorruption;
    agentSpan.setAttributes({
      'agent_tracelab.silent_corruption': silentCorruption,
      'agent_tracelab.task_success': taskSuccess,
    });
    agentSpan.end(taskSuccess ? 'ok' : 'data_loss');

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
      silentFailure: silentCorruption,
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
