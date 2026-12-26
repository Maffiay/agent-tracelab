import crypto from 'node:crypto';

/**
 * Zero-dependency Sentry v7 Envelope HTTP Exporter + Optional @sentry/node SDK Bridge.
 *
 * Maps OtelAgentTracer spans (`gen_ai.invoke_agent`, `gen_ai.chat`, `gen_ai.execute_tool`)
 * into valid Sentry Transaction Envelopes targeting Sentry's AI Agents dashboard:
 *   Dashboards -> AI Agents (Overview, Models, Tools), AI Spans, and Conversations.
 *
 * If `@sentry/node` is installed in node_modules AND `SENTRY_DSN` is set, the optional
 * SDK bridge activates automatically; otherwise the built-in zero-dependency Envelope
 * exporter posts directly to `https://<host>/api/<project_id>/envelope/`.
 */

export function parseSentryDsn(dsn) {
  if (!dsn || typeof dsn !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(dsn.trim());
  } catch {
    return null;
  }
  const publicKey = parsed.username;
  const pathParts = parsed.pathname.split('/').filter(Boolean);
  const projectId = pathParts[pathParts.length - 1];
  if (!publicKey || !projectId || !/^\d+$/.test(projectId)) return null;
  const prefix = pathParts.slice(0, -1).join('/');
  const basePath = prefix ? `/${prefix}` : '';
  const envelopeUrl = `${parsed.protocol}//${parsed.host}${basePath}/api/${projectId}/envelope/`;
  return {
    dsn: dsn.trim(),
    protocol: parsed.protocol,
    host: parsed.host,
    publicKey,
    projectId,
    envelopeUrl,
  };
}

function toSentrySeconds(epochMs) {
  return Number((epochMs / 1000).toFixed(6));
}

function normalizeSentryStatus(status) {
  const valid = new Set([
    'ok',
    'cancelled',
    'unknown_error',
    'invalid_argument',
    'deadline_exceeded',
    'not_found',
    'already_exists',
    'permission_denied',
    'resource_exhausted',
    'failed_precondition',
    'aborted',
    'out_of_range',
    'unimplemented',
    'internal_error',
    'unavailable',
    'data_loss',
    'unauthenticated',
  ]);
  return valid.has(status) ? status : 'internal_error';
}

/**
 * Convert one trace from OtelAgentTracer into a Sentry Transaction payload + Envelope string.
 */
export function buildSentryTransactionPayload(spans, {
  environment = 'production',
  release = 'agent-tracelab@1.0.0',
  tags = {},
} = {}) {
  if (!Array.isArray(spans) || spans.length === 0) {
    throw new Error('Cannot build Sentry transaction from empty span list');
  }

  const root = spans.find((s) => !s.parentSpanId) || spans[0];
  const children = spans.filter((s) => s.spanId !== root.spanId);
  const eventId = crypto.randomBytes(16).toString('hex');
  const rootEndMs = root.ended ? root.endTimeMs : Date.now();

  const childPayloads = children.map((span) => {
    const endMs = span.ended ? span.endTimeMs : Math.max(rootEndMs, span.startTimeMs + 1);
    const data = { ...span.attributes };
    if (!span.ended) {
      data['agent_tracelab.orphaned_span'] = true;
    }
    return {
      trace_id: span.traceId,
      span_id: span.spanId,
      parent_span_id: span.parentSpanId || root.spanId,
      op: span.op,
      description: span.name,
      origin: 'manual.ai.agent_tracelab',
      status: normalizeSentryStatus(span.status),
      start_timestamp: toSentrySeconds(span.startTimeMs),
      timestamp: toSentrySeconds(endMs),
      data,
    };
  });

  // Aggregate gen_ai token metrics onto root measurements for Sentry Overview clarity.
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  for (const s of spans) {
    totalInputTokens += Number(s.attributes['gen_ai.usage.input_tokens'] || 0);
    totalOutputTokens += Number(s.attributes['gen_ai.usage.output_tokens'] || 0);
  }

  const rootData = {
    ...root.attributes,
    'gen_ai.usage.total_tokens': totalInputTokens + totalOutputTokens,
  };
  if (!root.ended) {
    rootData['agent_tracelab.orphaned_span'] = true;
  }

  return {
    event_id: eventId,
    type: 'transaction',
    platform: 'node',
    environment,
    release,
    transaction: root.name,
    transaction_info: { source: 'custom' },
    start_timestamp: toSentrySeconds(root.startTimeMs),
    timestamp: toSentrySeconds(rootEndMs),
    sdk: {
      name: 'sentry.javascript.agent-tracelab',
      version: '1.0.0',
    },
    tags: {
      'agent_tracelab.scenario': root.attributes['agent_tracelab.scenario'] || 'unknown',
      'agent_tracelab.mode': root.attributes['agent_tracelab.mode'] || 'unknown',
      ...tags,
    },
    contexts: {
      trace: {
        trace_id: root.traceId,
        span_id: root.spanId,
        parent_span_id: root.parentSpanId,
        op: root.op,
        description: root.name,
        origin: 'manual.ai.agent_tracelab',
        status: normalizeSentryStatus(root.status),
        data: rootData,
      },
      runtime: {
        name: 'node',
        version: process.version,
      },
    },
    measurements: {
      gen_ai_input_tokens: { value: totalInputTokens, unit: 'none' },
      gen_ai_output_tokens: { value: totalOutputTokens, unit: 'none' },
    },
    spans: childPayloads,
  };
}

export function serializeSentryEnvelope(transactionPayload, dsn = null) {
  const payloadJson = JSON.stringify(transactionPayload);
  const payloadBytes = Buffer.byteLength(payloadJson, 'utf8');
  const envelopeHeader = {
    event_id: transactionPayload.event_id,
    sent_at: new Date().toISOString(),
    sdk: transactionPayload.sdk,
    ...(dsn ? { dsn } : {}),
  };
  const itemHeader = {
    type: 'transaction',
    length: payloadBytes,
    content_type: 'application/json',
  };
  return `${JSON.stringify(envelopeHeader)}\n${JSON.stringify(itemHeader)}\n${payloadJson}\n`;
}

export function buildSentryAuthHeader(parsedDsn) {
  const ts = Math.floor(Date.now() / 1000);
  return `Sentry sentry_version=7, sentry_client=agent-tracelab/1.0.0, sentry_timestamp=${ts}, sentry_key=${parsedDsn.publicKey}`;
}

/**
 * Optional official @sentry/node bridge: dynamically imports @sentry/node only if
 * already installed locally, never triggering network package fetches.
 */
export async function tryLoadOfficialSentrySdk(dsn, environment = 'production') {
  if (!dsn) return null;
  try {
    const Sentry = await import('@sentry/node');
    if (typeof Sentry.init === 'function') {
      Sentry.init({
        dsn,
        environment,
        tracesSampleRate: 1.0,
        sendDefaultPii: false,
      });
      return Sentry;
    }
  } catch {
    // Zero-dependency mode: fall back silently to built-in Sentry Envelope exporter.
  }
  return null;
}

/**
 * Flush trace payloads to live Sentry ingestion endpoint via zero-dependency Envelope API
 * (or optional official @sentry/node SDK when present).
 */
export async function exportTracesToSentry({
  tracer,
  traceIds,
  dsn = process.env.SENTRY_DSN,
  environment = process.env.SENTRY_ENVIRONMENT || 'production',
  preferSdk = true,
} = {}) {
  const envelopes = [];
  const payloads = [];
  for (const tid of traceIds) {
    const spans = tracer.getTraceSpans(tid);
    if (!spans.length) continue;
    const tx = buildSentryTransactionPayload(spans, { environment });
    payloads.push(tx);
    envelopes.push(serializeSentryEnvelope(tx, dsn || null));
  }

  if (!dsn) {
    return {
      mode: 'offline_envelope_export',
      sentCount: 0,
      exportedCount: envelopes.length,
      envelopes,
      payloads,
    };
  }

  const parsed = parseSentryDsn(dsn);
  if (!parsed) {
    throw new Error('Invalid SENTRY_DSN format. Expected https://<key>@<host>/<project_id>');
  }

  // Optional @sentry/node hook: if installed, emit a verified SDK transaction marker as well.
  let sdkUsed = false;
  if (preferSdk) {
    const sdk = await tryLoadOfficialSentrySdk(dsn, environment);
    if (sdk && typeof sdk.startSpan === 'function') {
      sdkUsed = true;
      for (const tx of payloads) {
        await sdk.startSpan(
          {
            name: tx.transaction,
            op: tx.contexts.trace.op,
            attributes: tx.contexts.trace.data,
          },
          async () => {
            for (const child of tx.spans) {
              sdk.startSpanManual(
                {
                  name: child.description,
                  op: child.op,
                  attributes: child.data,
                },
                (s) => s.end()
              );
            }
          }
        );
      }
      if (typeof sdk.flush === 'function') {
        await sdk.flush(4000);
      }
      return {
        mode: 'official_sentry_sdk',
        sdkUsed,
        sentCount: payloads.length,
        exportedCount: envelopes.length,
        envelopes,
        payloads,
      };
    }
  }

  // Built-in zero-dependency Sentry Envelope v7 HTTP POST
  let sentCount = 0;
  const statuses = [];
  for (const body of envelopes) {
    const res = await fetch(parsed.envelopeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-sentry-envelope',
        'X-Sentry-Auth': buildSentryAuthHeader(parsed),
      },
      body,
    });
    statuses.push(res.status);
    if (res.ok) sentCount += 1;
  }

  return {
    mode: 'zero_dep_envelope_http',
    sdkUsed,
    sentCount,
    exportedCount: envelopes.length,
    statuses,
    envelopes,
    payloads,
  };
}
