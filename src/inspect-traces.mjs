import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_TRACE_PATH = path.resolve(__dirname, '../out/otel-traces.json');

function decodeOtlpAttrs(attrs = []) {
  const obj = {};
  for (const a of attrs) {
    const v = a.value || {};
    if ('stringValue' in v) obj[a.key] = v.stringValue;
    else if ('intValue' in v) obj[a.key] = Number(v.intValue);
    else if ('doubleValue' in v) obj[a.key] = Number(v.doubleValue);
    else if ('boolValue' in v) obj[a.key] = v.boolValue;
  }
  return obj;
}

function durationMs(span) {
  const start = BigInt(span.startTimeUnixNano);
  const end = BigInt(span.endTimeUnixNano);
  return Number(end - start) / 1_000_000;
}

export async function inspectTraces(tracePath = DEFAULT_TRACE_PATH) {
  const raw = await fs.readFile(tracePath, 'utf8');
  const data = JSON.parse(raw);
  const spans = data.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];

  const byTrace = new Map();
  for (const s of spans) {
    if (!byTrace.has(s.traceId)) byTrace.set(s.traceId, []);
    byTrace.get(s.traceId).push(s);
  }

  console.log(`\nLoaded ${spans.length} OTLP spans across ${byTrace.size} traces from ${tracePath}\n`);

  const shownKeys = new Set();
  for (const [traceId, traceSpans] of byTrace.entries()) {
    const root = traceSpans.find((s) => !s.parentSpanId) || traceSpans[0];
    const rootAttrs = decodeOtlpAttrs(root.attributes);
    const key = `${rootAttrs['agent_tracelab.scenario']}:${rootAttrs['agent_tracelab.mode']}`;
    if (shownKeys.has(key)) continue;
    shownKeys.add(key);

    console.log(`=== ${key} (traceId=${traceId.slice(0, 12)}..., conv=${rootAttrs['gen_ai.conversation.id']}) ===`);
    const childrenByParent = new Map();
    for (const sp of traceSpans) {
      const p = sp.parentSpanId || '__root__';
      if (!childrenByParent.has(p)) childrenByParent.set(p, []);
      childrenByParent.get(p).push(sp);
    }

    function printTree(span, depth = 0) {
      const attrs = decodeOtlpAttrs(span.attributes);
      const indent = '  '.repeat(depth);
      const op = attrs['sentry.op'] || 'internal';
      const dur = durationMs(span).toFixed(2);
      const tok =
        attrs['gen_ai.usage.input_tokens'] !== undefined
          ? ` in=${attrs['gen_ai.usage.input_tokens']} out=${attrs['gen_ai.usage.output_tokens'] ?? 0}`
          : '';
      const err = attrs['error.type'] ? ` ERROR=${attrs['error.type']}` : '';
      const orphan =
        attrs['agent_tracelab.orphaned_span'] || attrs['agent_tracelab.orphaned_after_parent_end']
          ? ' [ORPHANED_SPAN_LEAK]'
          : '';
      console.log(`${indent}├─ [${op}] ${span.name} (${dur}ms)${tok}${err}${orphan}`);
      const kids = childrenByParent.get(span.spanId) || [];
      for (const kid of kids) printTree(kid, depth + 1);
    }

    printTree(root, 0);
    console.log('');
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  await inspectTraces(process.argv[2] || DEFAULT_TRACE_PATH);
}
