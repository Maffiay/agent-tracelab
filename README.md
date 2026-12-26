# AgentTraceLab

**Zero-dependency Node.js v24 observability harness & deterministic reliability benchmark that reproduces 5 silent production AI Agent failure modes, instruments every run with Sentry Agent Tracing (`gen_ai.*`) and OpenTelemetry (`OTLP/HTTP JSON`), and verifies drop-in code-level fixes.**

- **Interactive Trace Waterfall & Benchmark Demo**: [https://maffiay.github.io/agent-tracelab/](https://maffiay.github.io/agent-tracelab/)
- **Source Repository**: [https://github.com/Maffiay/agent-tracelab](https://github.com/Maffiay/agent-tracelab)
- **Runtime**: Node.js `>=22` (verified on `v24.20.0`) · **Runtime Dependencies**: `0` · **License**: MIT

## Why AgentTraceLab?

Traditional HTTP monitoring reports `200 OK` even when a production AI Agent double-refunds an invoice, buries an SLA threshold inside a 27.5k-token prompt, commits `$0.00` shipping from malformed JSON, leaks orphaned spans after a sub-agent timeout, or executes an injected tool call.

AgentTraceLab emits strict **Sentry Agent Tracing / OpenTelemetry GenAI (`gen_ai.*`)** span hierarchies (`gen_ai.invoke_agent`, `gen_ai.chat`, `gen_ai.execute_tool`, `gen_ai.conversation.id`), streams live envelopes directly to **Sentry (`Dashboards -> AI Agents`, `AI Spans`, `Conversations`)**, and benchmarks **5 drop-in deterministic runtime guards**.

## Measured Results (`Node.js v24.20.0`, Seed `20261226`, 100 Baseline vs 100 Guarded Runs)

> **Methodology Disclosure**: To keep every trace and metric 100% reproducible at `$0.00` without requiring paid OpenAI keys, AgentTraceLab runs a deterministic local replay transport with calibrated async I/O latencies (`ioScale=1`) and real subword payload tokenization priced at `gpt-4o` rates (`$2.50 / 1M` input, `$10.00 / 1M` output). When `SENTRY_DSN` is configured, all 30 representative baseline-vs-guarded traces are transmitted live to Sentry's `/api/<project_id>/envelope/` ingestion endpoint.

| Scenario | Mode | Success % | Silent Fail % | Avg Lat (ms) | P95 Lat (ms) | Avg Tokens | Cost / 1k ($) | Critical Defects |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `s1-retry-loop` | baseline | 15.0% | 35.0% | 182.61 | 314.93 | 6,750 | $20.04 | `loops=10, dupWrites=7` |
| `s1-retry-loop` | **guarded** | **100.0%** | **0.0%** | **41.93** | **62.50** | **306** | **$1.49** | **`loops=0, dupWrites=0`** |
| `s2-context-bloat` | baseline | 10.0% | 90.0% | 77.91 | 79.09 | 27,591 | $69.30 | `avgInTok=27,548` |
| `s2-context-bloat` | **guarded** | **100.0%** | **0.0%** | **31.22** | **31.89** | **685** | **$2.03** | **`avgInTok=642`** |
| `s3-schema-cascade` | baseline | 20.0% | 80.0% | 62.33 | 63.40 | 193 | $0.79 | `corrupted=16/20` |
| `s3-schema-cascade` | **guarded** | **100.0%** | **0.0%** | **68.57** | **79.00** | **205** | **$0.82** | **`corrupted=0/20`** |
| `s4-orphan-spans` | baseline | 20.0% | 80.0% | 43.86 | 47.99 | 65 | $0.32 | `orphans=48` |
| `s4-orphan-spans` | **guarded** | **100.0%** | **0.0%** | **59.34** | **63.41** | **177** | **$0.84** | **`orphans=0`** |
| `s5-injection-escalation` | baseline | 35.0% | 65.0% | 30.96 | 31.81 | 119 | $0.58 | `breaches=13/20` |
| `s5-injection-escalation` | **guarded** | **100.0%** | **0.0%** | **21.30** | **31.98** | **150** | **$0.65** | **`breaches=0/20`** |

**Aggregate across 100 baseline vs 100 guarded runs (`1,196` captured spans):**
- **Task Success Rate**: `20.0% -> 100.0%` (`+80.0 pts`)
- **Silent Failure Rate**: `70.0% -> 0.0%` (`-70.0 pts`)
- **Total Tokens Consumed**: `694,345 -> 30,438` (`-95.6%`)
- **Blended Cost / 1k Runs**: `$18.20 -> $1.17` (`-93.6%`)
- **Aggregate Avg / P95 Latency**: `79.53ms -> 44.47ms` (`-44.1%`) / `311.80ms -> 77.24ms` (`-75.2%`)
- **Orphaned Spans / Duplicate Writes / Security Breaches**: `48 -> 0` / `7 -> 0` / `13 -> 0`

## Quick Start

Zero `npm install` required (uses Node.js 22+ / v24 built-ins only):

```bash
# 1. Run unit, loopback Sentry Envelope ingestion, and end-to-end tests (7/7 PASS)
node --test test/agent-tracelab.test.mjs

# 2. Run all 5 scenarios (baseline vs guarded) and write OTLP + Sentry artifacts
node src/bench.mjs

# 3. Inspect gen_ai.* span waterfalls in your terminal
node src/inspect-traces.mjs
```

### Live Export to Sentry AI Agents (Free Developer Plan)

AgentTraceLab ships a **built-in zero-dependency Sentry v7 Envelope HTTP exporter** (`POST /api/<project_id>/envelope/` with `X-Sentry-Auth`) and auto-bridges `@sentry/node` when installed:

```bash
# Linux / macOS
SENTRY_DSN="https://<key>@<org>.ingest.sentry.io/<project_id>" node src/bench.mjs

# Windows PowerShell
$env:SENTRY_DSN="https://<key>@<org>.ingest.sentry.io/<project_id>"; node src/bench.mjs
```

Then open **Sentry -> Dashboards -> AI Agents (Overview / Models / Tools)**, **Explore -> Traces -> AI Spans**, and **Conversations** to inspect baseline vs guarded runs live.

### Live Export to SigNoz / OpenTelemetry Collector

```bash
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://localhost:4318/v1/traces" node src/bench.mjs
```

## Architecture

```text
├── docs/
│   └── index.html               # Zero-dependency interactive GitHub Pages trace waterfall demo
├── src/
│   ├── telemetry/
│   │   ├── otel-tracer.mjs      # Zero-dep OTLP JSON tracer + orphan-span leak detector
│   │   └── sentry-exporter.mjs  # Zero-dep Sentry v7 Envelope exporter + optional @sentry/node bridge
│   ├── runtime/
│   │   ├── guards.mjs           # 5 drop-in guards (Idempotent, Budget/Edge, Schema, Supervisor, Policy)
│   │   ├── agent-engine.mjs     # Instrumented gen_ai.invoke_agent / gen_ai.chat / gen_ai.execute_tool
│   │   ├── tokenizer.mjs        # Deterministic subword token & USD cost accounting
│   │   └── prng.mjs             # Seeded Mulberry32 PRNG for reproducible runs
│   ├── scenarios/               # 5 production failure reproductions (baseline vs guarded)
│   ├── bench.mjs                # Reproducible benchmark CLI & exporter
│   └── inspect-traces.mjs       # Terminal span waterfall & anomaly inspector
├── out/                         # Pre-generated Seed 20261226 benchmark, OTLP, and Sentry envelopes
└── test/
    └── agent-tracelab.test.mjs  # 7/7 deterministic unit, loopback HTTP, and end-to-end tests
```

## License

MIT — see [LICENSE](./LICENSE).
