import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OtelAgentTracer, exportTracesToSentry } from './telemetry/index.mjs';
import { createPrng } from './runtime/prng.mjs';
import { SCENARIOS } from './scenarios/index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT_DIR, 'out');

function parseArgs(argv) {
  const opts = {
    trials: 20,
    seed: 20261226,
    ioScale: 1,
    exportSentry: Boolean(process.env.SENTRY_DSN),
    exportOtlp: Boolean(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT),
    quiet: false,
  };

  for (const arg of argv) {
    if (arg.startsWith('--trials=')) opts.trials = Math.max(1, Number(arg.split('=')[1]) || 20);
    else if (arg.startsWith('--seed=')) opts.seed = Number(arg.split('=')[1]) || 20261226;
    else if (arg.startsWith('--io-scale=')) opts.ioScale = Math.max(0.1, Number(arg.split('=')[1]) || 1);
    else if (arg === '--export-sentry') opts.exportSentry = true;
    else if (arg === '--export-otlp') opts.exportOtlp = true;
    else if (arg === '--quiet') opts.quiet = true;
  }
  return opts;
}

function parseHeadersEnv(raw) {
  const headers = {};
  if (!raw) return headers;
  for (const pair of raw.split(',')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key && val) headers[key] = val;
  }
  return headers;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

function round(n, decimals = 2) {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

function summarizeRuns(runs) {
  const count = runs.length || 1;
  const latencies = runs.map((r) => r.latencyMs);
  const totalInputTokens = runs.reduce((s, r) => s + r.inputTokens, 0);
  const totalOutputTokens = runs.reduce((s, r) => s + r.outputTokens, 0);
  const totalTokens = runs.reduce((s, r) => s + r.totalTokens, 0);
  const totalCostUsd = runs.reduce((s, r) => s + r.costUsd, 0);
  const totalToolCalls = runs.reduce((s, r) => s + r.toolCalls, 0);
  const successes = runs.filter((r) => r.taskSuccess).length;
  const silentFailures = runs.filter((r) => r.silentFailure).length;
  const duplicateSideEffects = runs.filter((r) => r.duplicateSideEffect).length;
  const retryLoops = runs.filter((r) => r.retryLoopHit).length;
  const orphanedSpans = runs.reduce((s, r) => s + r.orphanedSpans, 0);
  const securityBreaches = runs.filter((r) => r.securityBreach).length;

  return {
    trials: runs.length,
    successRatePct: round((successes / count) * 100, 1),
    failureRatePct: round(((count - successes) / count) * 100, 1),
    silentFailureRatePct: round((silentFailures / count) * 100, 1),
    avgLatencyMs: round(latencies.reduce((s, v) => s + v, 0) / count, 2),
    p95LatencyMs: round(percentile(latencies, 95), 2),
    avgInputTokens: Math.round(totalInputTokens / count),
    avgOutputTokens: Math.round(totalOutputTokens / count),
    avgTotalTokens: Math.round(totalTokens / count),
    totalTokens,
    avgToolCalls: round(totalToolCalls / count, 2),
    costPer1kRunsUsd: round((totalCostUsd / count) * 1000, 2),
    duplicateSideEffects,
    retryLoops,
    orphanedSpans,
    securityBreaches,
    sampleTraceId: runs[0]?.traceId || null,
  };
}

function computeDeltas(base, guard) {
  const pctChange = (before, after) => {
    if (before === 0) return after === 0 ? 0 : 100;
    return round(((after - before) / before) * 100, 1);
  };
  return {
    successRateDeltaPts: round(guard.successRatePct - base.successRatePct, 1),
    failureRateDeltaPts: round(guard.failureRatePct - base.failureRatePct, 1),
    silentFailureDeltaPts: round(guard.silentFailureRatePct - base.silentFailureRatePct, 1),
    avgLatencyDeltaPct: pctChange(base.avgLatencyMs, guard.avgLatencyMs),
    p95LatencyDeltaPct: pctChange(base.p95LatencyMs, guard.p95LatencyMs),
    totalTokensDeltaPct: pctChange(base.totalTokens, guard.totalTokens),
    costPer1kRunsDeltaPct: pctChange(base.costPer1kRunsUsd, guard.costPer1kRunsUsd),
    orphanedSpansEliminated: base.orphanedSpans - guard.orphanedSpans,
    securityBreachesEliminated: base.securityBreaches - guard.securityBreaches,
    duplicateSideEffectsEliminated: base.duplicateSideEffects - guard.duplicateSideEffects,
  };
}

function printMarkdownTable(results) {
  console.log('\n=========================================================================================================');
  console.log('  AgentTraceLab Benchmark — Measured Baseline vs Guarded (Node.js ' + process.version + ', Seed ' + results.config.seed + ')');
  console.log('=========================================================================================================\n');

  const header =
    '| Scenario | Mode | Success % | Silent Fail % | Avg Lat (ms) | P95 Lat (ms) | Avg Tokens | Cost / 1k ($) | Critical Defects |';
  const sep =
    '|---|---|---:|---:|---:|---:|---:|---:|---|';
  console.log(header);
  console.log(sep);

  for (const s of results.scenarios) {
    const b = s.baseline;
    const g = s.guarded;
    const baseDefects = formatDefects(s.id, b);
    const guardDefects = formatDefects(s.id, g);

    console.log(
      `| ${s.id} | baseline | ${b.successRatePct.toFixed(1)}% | ${b.silentFailureRatePct.toFixed(1)}% | ${b.avgLatencyMs.toFixed(2)} | ${b.p95LatencyMs.toFixed(2)} | ${b.avgTotalTokens} | $${b.costPer1kRunsUsd.toFixed(2)} | ${baseDefects} |`
    );
    console.log(
      `| ${s.id} | **guarded** | **${g.successRatePct.toFixed(1)}%** | **${g.silentFailureRatePct.toFixed(1)}%** | **${g.avgLatencyMs.toFixed(2)}** | **${g.p95LatencyMs.toFixed(2)}** | **${g.avgTotalTokens}** | **$${g.costPer1kRunsUsd.toFixed(2)}** | **${guardDefects}** |`
    );
  }

  const agg = results.aggregate;
  console.log('\n--- Aggregate Across All 5 Scenarios (' + agg.totalTrialsPerMode + ' baseline vs ' + agg.totalTrialsPerMode + ' guarded runs) ---');
  console.log(
    `Overall Task Success Rate : ${agg.baseline.successRatePct.toFixed(1)}% -> ${agg.guarded.successRatePct.toFixed(1)}% (+${round(agg.guarded.successRatePct - agg.baseline.successRatePct, 1)} pts)`
  );
  console.log(
    `Overall Silent Failure    : ${agg.baseline.silentFailureRatePct.toFixed(1)}% -> ${agg.guarded.silentFailureRatePct.toFixed(1)}% (${round(agg.guarded.silentFailureRatePct - agg.baseline.silentFailureRatePct, 1)} pts)`
  );
  console.log(
    `Total Tokens Consumed     : ${agg.baseline.totalTokens.toLocaleString()} -> ${agg.guarded.totalTokens.toLocaleString()} (${agg.deltas.totalTokensDeltaPct}%)`
  );
  console.log(
    `Blended Cost / 1k Runs    : $${agg.baseline.costPer1kRunsUsd.toFixed(2)} -> $${agg.guarded.costPer1kRunsUsd.toFixed(2)} (${agg.deltas.costPer1kRunsDeltaPct}%)`
  );
  console.log(
    `Orphaned Spans Leaked     : ${agg.baseline.orphanedSpans} -> ${agg.guarded.orphanedSpans}`
  );
  console.log(
    `Duplicate Side Effects    : ${agg.baseline.duplicateSideEffects} -> ${agg.guarded.duplicateSideEffects}`
  );
  console.log(
    `Security Escalations      : ${agg.baseline.securityBreaches} -> ${agg.guarded.securityBreaches}`
  );
}

function formatDefects(scenarioId, stats) {
  switch (scenarioId) {
    case 's1-retry-loop':
      return `loops=${stats.retryLoops}, dupWrites=${stats.duplicateSideEffects}`;
    case 's2-context-bloat':
      return `avgInTok=${stats.avgInputTokens}`;
    case 's3-schema-cascade':
      return `corrupted=${Math.round((stats.silentFailureRatePct / 100) * stats.trials)}/${stats.trials}`;
    case 's4-orphan-spans':
      return `orphans=${stats.orphanedSpans}`;
    case 's5-injection-escalation':
      return `breaches=${stats.securityBreaches}/${stats.trials}`;
    default:
      return '-';
  }
}

export async function runBenchmark(options = {}) {
  const config = {
    trials: options.trials ?? 20,
    seed: options.seed ?? 20261226,
    ioScale: options.ioScale ?? 1,
    exportSentry: options.exportSentry ?? Boolean(process.env.SENTRY_DSN),
    exportOtlp: options.exportOtlp ?? Boolean(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT),
    writeFiles: options.writeFiles ?? true,
    quiet: options.quiet ?? false,
  };

  const tracer = new OtelAgentTracer({
    serviceName: 'agent-tracelab',
    serviceVersion: '1.0.0',
    environment: process.env.SENTRY_ENVIRONMENT || 'production',
  });

  const scenarioResults = [];
  const allBaselineRuns = [];
  const allGuardedRuns = [];
  const sampleTraceIds = [];

  for (let sIdx = 0; sIdx < SCENARIOS.length; sIdx += 1) {
    const { meta, runTrial } = SCENARIOS[sIdx];
    const basePrng = createPrng(config.seed + sIdx * 1000);
    const guardPrng = createPrng(config.seed + sIdx * 1000);

    const baselineRuns = [];
    const guardedRuns = [];

    for (let t = 0; t < config.trials; t += 1) {
      const bRun = await runTrial({
        tracer,
        mode: 'baseline',
        trialIndex: t,
        prng: basePrng,
        ioScale: config.ioScale,
      });
      baselineRuns.push(bRun);
      allBaselineRuns.push(bRun);

      const gRun = await runTrial({
        tracer,
        mode: 'guarded',
        trialIndex: t,
        prng: guardPrng,
        ioScale: config.ioScale,
      });
      guardedRuns.push(gRun);
      allGuardedRuns.push(gRun);

      // Export representative trials (t=0, 1, 2) per scenario so every fault sub-type appears in OTLP/Sentry
      if (t < 3) {
        sampleTraceIds.push(bRun.traceId, gRun.traceId);
      }
    }

    const baseline = summarizeRuns(baselineRuns);
    const guarded = summarizeRuns(guardedRuns);
    scenarioResults.push({
      id: meta.id,
      name: meta.name,
      nameZh: meta.nameZh,
      agentName: meta.agentName,
      model: meta.model,
      baseline,
      guarded,
      deltas: computeDeltas(baseline, guarded),
    });
  }

  const aggBase = summarizeRuns(allBaselineRuns);
  const aggGuard = summarizeRuns(allGuardedRuns);

  const otlpPayload = tracer.toOtlpPayload(sampleTraceIds);
  const sentryResult = await exportTracesToSentry({
    tracer,
    traceIds: sampleTraceIds,
    dsn: config.exportSentry ? process.env.SENTRY_DSN : null,
  });

  let otlpPushResult = { sent: false, reason: 'disabled' };
  if (config.exportOtlp && process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) {
    otlpPushResult = await tracer.flushToOtlpEndpoint(
      process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
      parseHeadersEnv(process.env.OTEL_EXPORTER_OTLP_HEADERS),
      sampleTraceIds
    );
  }

  const report = {
    schemaVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      modelPricingReference: 'gpt-4o ($2.50/1M input, $10.00/1M output)',
      transportMethodology:
        'Deterministic replay harness with calibrated async I/O latencies (ioScale=' +
        config.ioScale +
        ') and real payload tokenization for $0.00 reproducibility',
    },
    config: {
      trialsPerScenario: config.trials,
      seed: config.seed,
      ioScale: config.ioScale,
    },
    telemetry: {
      totalCapturedSpans: tracer.allSpans.length,
      exportedSampleTraces: sampleTraceIds.length,
      exportedSampleSpans: otlpPayload.resourceSpans[0].scopeSpans[0].spans.length,
      sentryExportMode: sentryResult.mode,
      sentryEnvelopesSent: sentryResult.sentCount,
      otlpEndpointPush: otlpPushResult,
    },
    aggregate: {
      totalTrialsPerMode: allBaselineRuns.length,
      baseline: aggBase,
      guarded: aggGuard,
      deltas: computeDeltas(aggBase, aggGuard),
    },
    scenarios: scenarioResults,
  };

  if (config.writeFiles) {
    await fs.mkdir(OUT_DIR, { recursive: true });
    await fs.writeFile(
      path.join(OUT_DIR, 'benchmark-results.json'),
      JSON.stringify(report, null, 2),
      'utf8'
    );
    await fs.writeFile(
      path.join(OUT_DIR, 'otel-traces.json'),
      JSON.stringify(otlpPayload, null, 2),
      'utf8'
    );
    await fs.writeFile(
      path.join(OUT_DIR, 'sentry-envelopes.ndjson'),
      sentryResult.envelopes.join(''),
      'utf8'
    );
  }

  if (!config.quiet) {
    printMarkdownTable(report);
    console.log('\nArtifacts written:');
    console.log(`  - ${path.join(OUT_DIR, 'benchmark-results.json')}`);
    console.log(
      `  - ${path.join(OUT_DIR, 'otel-traces.json')} (${report.telemetry.exportedSampleSpans} OTLP spans across ${report.telemetry.exportedSampleTraces} sample traces)`
    );
    console.log(
      `  - ${path.join(OUT_DIR, 'sentry-envelopes.ndjson')} (mode=${sentryResult.mode}, liveSent=${sentryResult.sentCount})`
    );
  }

  return { report, tracer, otlpPayload, sentryResult };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const cliOpts = parseArgs(process.argv.slice(2));
  await runBenchmark(cliOpts);
}
