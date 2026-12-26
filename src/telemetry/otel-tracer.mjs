import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

/**
 * Zero-dependency OpenTelemetry-compliant tracer with GenAI Semantic Conventions (gen_ai.*)
 * and live orphaned-span leak detection.
 *
 * Exports standard OTLP/HTTP JSON (`ExportTraceServiceRequest`) compatible with
 * SigNoz, Jaeger, Grafana Tempo, and the OpenTelemetry Collector.
 */

const SPAN_KIND_INTERNAL = 1;
const SPAN_KIND_CLIENT = 3;

const STATUS_CODE_UNSET = 0;
const STATUS_CODE_OK = 1;
const STATUS_CODE_ERROR = 2;

export function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function nowEpochMs() {
  return performance.timeOrigin + performance.now();
}

function msToUnixNanoString(epochMs) {
  const ns = BigInt(Math.round(epochMs * 1_000)) * 1_000n;
  return ns.toString();
}

function toOtlpValue(value) {
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(toOtlpValue) } };
  }
  if (value !== null && typeof value === 'object') {
    return { stringValue: JSON.stringify(value) };
  }
  return { stringValue: String(value ?? '') };
}

function attrsToOtlp(attrs) {
  const out = [];
  for (const [key, val] of Object.entries(attrs || {})) {
    if (val === undefined || val === null) continue;
    out.push({ key, value: toOtlpValue(val) });
  }
  return out;
}

export class Span {
  constructor({
    tracer,
    traceId,
    spanId,
    parentSpanId = null,
    name,
    op = 'internal',
    kind = SPAN_KIND_INTERNAL,
    attributes = {},
  }) {
    this._tracer = tracer;
    this.traceId = traceId;
    this.spanId = spanId;
    this.parentSpanId = parentSpanId;
    this.name = name;
    this.op = op;
    this.kind = kind;
    this.startTimeMs = nowEpochMs();
    this.endTimeMs = null;
    this.status = 'ok';
    this.statusMessage = '';
    this.attributes = { ...attributes };
    this.events = [];
    this.ended = false;
  }

  setAttribute(key, value) {
    if (value !== undefined && value !== null) {
      this.attributes[key] = value;
    }
    return this;
  }

  setAttributes(attrs) {
    for (const [k, v] of Object.entries(attrs || {})) {
      this.setAttribute(k, v);
    }
    return this;
  }

  addEvent(name, attributes = {}) {
    this.events.push({
      name,
      timeMs: nowEpochMs(),
      attributes: { ...attributes },
    });
    return this;
  }

  setStatus(status, message = '') {
    this.status = status;
    this.statusMessage = message;
    if (status !== 'ok' && message && !this.attributes['error.type']) {
      this.attributes['error.type'] = status;
    }
    return this;
  }

  end(status, message) {
    if (this.ended) return this;
    if (status) this.setStatus(status, message);
    this.endTimeMs = nowEpochMs();
    this.ended = true;
    this._tracer._markEnded(this);
    return this;
  }

  get durationMs() {
    const end = this.ended ? this.endTimeMs : nowEpochMs();
    return Math.max(0, end - this.startTimeMs);
  }

  toOtlpSpan() {
    const isErr = this.status !== 'ok' && this.status !== 'unset';
    const endMs = this.ended ? this.endTimeMs : nowEpochMs();
    const attrs = {
      'sentry.op': this.op,
      ...this.attributes,
    };
    if (!this.ended) {
      attrs['agent_tracelab.orphaned_span'] = true;
    }
    return {
      traceId: this.traceId,
      spanId: this.spanId,
      ...(this.parentSpanId ? { parentSpanId: this.parentSpanId } : {}),
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: msToUnixNanoString(this.startTimeMs),
      endTimeUnixNano: msToUnixNanoString(endMs),
      attributes: attrsToOtlp(attrs),
      events: this.events.map((ev) => ({
        timeUnixNano: msToUnixNanoString(ev.timeMs),
        name: ev.name,
        attributes: attrsToOtlp(ev.attributes),
      })),
      status: {
        code: isErr ? STATUS_CODE_ERROR : this.status === 'ok' ? STATUS_CODE_OK : STATUS_CODE_UNSET,
        ...(this.statusMessage ? { message: this.statusMessage } : {}),
      },
    };
  }
}

export class OtelAgentTracer {
  constructor({
    serviceName = 'agent-tracelab',
    serviceVersion = '1.0.0',
    environment = process.env.SENTRY_ENVIRONMENT || 'production',
  } = {}) {
    this.serviceName = serviceName;
    this.serviceVersion = serviceVersion;
    this.environment = environment;
    this.allSpans = [];
    this.activeSpans = new Map();
    this.traces = new Map();
  }

  startSpan({
    name,
    op = 'internal',
    parent = null,
    traceId = null,
    kind = SPAN_KIND_INTERNAL,
    attributes = {},
  }) {
    const resolvedTraceId = parent ? parent.traceId : traceId || randomHex(16);
    const span = new Span({
      tracer: this,
      traceId: resolvedTraceId,
      spanId: randomHex(8),
      parentSpanId: parent ? parent.spanId : null,
      name,
      op,
      kind,
      attributes,
    });
    this.allSpans.push(span);
    this.activeSpans.set(span.spanId, span);
    if (!this.traces.has(resolvedTraceId)) {
      this.traces.set(resolvedTraceId, []);
    }
    this.traces.get(resolvedTraceId).push(span);
    return span;
  }

  startAgentSpan({ agentName, conversationId, model, parent = null, attributes = {} }) {
    return this.startSpan({
      name: `invoke_agent ${agentName}`,
      op: 'gen_ai.invoke_agent',
      parent,
      kind: SPAN_KIND_INTERNAL,
      attributes: {
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.agent.name': agentName,
        'gen_ai.conversation.id': conversationId,
        ...(model ? { 'gen_ai.request.model': model } : {}),
        ...attributes,
      },
    });
  }

  startChatSpan({
    model,
    provider = 'openai',
    agentName,
    conversationId,
    parent,
    attributes = {},
  }) {
    return this.startSpan({
      name: `chat ${model}`,
      op: 'gen_ai.chat',
      parent,
      kind: SPAN_KIND_CLIENT,
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': provider,
        'gen_ai.request.model': model,
        'gen_ai.response.model': model,
        ...(agentName ? { 'gen_ai.agent.name': agentName } : {}),
        ...(conversationId ? { 'gen_ai.conversation.id': conversationId } : {}),
        ...attributes,
      },
    });
  }

  startToolSpan({
    toolName,
    toolCallId = randomHex(6),
    agentName,
    conversationId,
    parent,
    attributes = {},
  }) {
    return this.startSpan({
      name: `execute_tool ${toolName}`,
      op: 'gen_ai.execute_tool',
      parent,
      kind: SPAN_KIND_CLIENT,
      attributes: {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': toolName,
        'gen_ai.tool.call.id': toolCallId,
        ...(agentName ? { 'gen_ai.agent.name': agentName } : {}),
        ...(conversationId ? { 'gen_ai.conversation.id': conversationId } : {}),
        ...attributes,
      },
    });
  }

  _markEnded(span) {
    this.activeSpans.delete(span.spanId);
  }

  getOrphanedSpans(traceId = null) {
    const orphans = [];
    for (const span of this.activeSpans.values()) {
      if (!traceId || span.traceId === traceId) {
        orphans.push(span);
      }
    }
    return orphans;
  }

  getTraceSpans(traceId) {
    return this.traces.get(traceId) || [];
  }

  /**
   * Build standard OTLP/HTTP JSON ExportTraceServiceRequest payload.
   * Accepts an optional subset of traceIds to keep exported sample files concise.
   */
  toOtlpPayload(traceIds = null) {
    const selectedSpans = traceIds
      ? this.allSpans.filter((s) => traceIds.includes(s.traceId))
      : this.allSpans;

    return {
      resourceSpans: [
        {
          resource: {
            attributes: attrsToOtlp({
              'service.name': this.serviceName,
              'service.version': this.serviceVersion,
              'deployment.environment.name': this.environment,
              'telemetry.sdk.name': 'agent-tracelab-otel',
              'telemetry.sdk.language': 'nodejs',
              'telemetry.sdk.version': this.serviceVersion,
            }),
          },
          scopeSpans: [
            {
              scope: {
                name: 'agent-tracelab.gen_ai',
                version: this.serviceVersion,
              },
              spans: selectedSpans.map((s) => s.toOtlpSpan()),
            },
          ],
        },
      ],
    };
  }

  /**
   * Optional live OTLP/HTTP JSON push (compatible with SigNoz, Jaeger, OTel Collector).
   */
  async flushToOtlpEndpoint(endpoint, headers = {}, traceIds = null) {
    if (!endpoint) return { sent: false, reason: 'no_endpoint' };
    const payload = this.toOtlpPayload(traceIds);
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(payload),
    });
    return {
      sent: res.ok,
      status: res.status,
      spanCount: payload.resourceSpans[0].scopeSpans[0].spans.length,
    };
  }
}
