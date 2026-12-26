import crypto from 'node:crypto';
import path from 'node:path';
import { estimateTokens } from './tokenizer.mjs';

/**
 * Reusable production reliability & security guards for Node.js AI Agents.
 * Zero external dependencies. Designed to pair directly with Sentry / OTLP gen_ai.* tracing.
 */

// ---------------------------------------------------------------------------
// Guard 1: Canonical Tool-Call Deduplicator + Idempotent Circuit Breaker
// Fixes Failure Mode #1: Infinite Tool-Call Retry Loop & Token Burn
// ---------------------------------------------------------------------------
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function fingerprintToolCall(toolName, args) {
  const payload = `${toolName}:${canonicalJson(args ?? {})}`;
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

const NON_RETRYABLE_STATUS = new Set([400, 401, 403, 404, 409, 422]);

export class IdempotentToolGuard {
  constructor({
    maxAttemptsPerFingerprint = 2,
    maxTotalSteps = 6,
    maxConsecutiveFailures = 2,
  } = {}) {
    this.maxAttemptsPerFingerprint = maxAttemptsPerFingerprint;
    this.maxTotalSteps = maxTotalSteps;
    this.maxConsecutiveFailures = maxConsecutiveFailures;
    this.attemptsByFingerprint = new Map();
    this.completedByIdempotencyKey = new Map();
    this.consecutiveFailures = 0;
    this.circuitOpen = false;
  }

  deriveIdempotencyKey(conversationId, toolName, args) {
    const fp = fingerprintToolCall(toolName, args);
    return `idem_${conversationId}_${fp}`;
  }

  checkBeforeCall({ conversationId, toolName, args, stepIndex }) {
    if (this.circuitOpen) {
      return { allowed: false, reason: 'circuit_open', cachedResult: null };
    }
    if (stepIndex >= this.maxTotalSteps) {
      this.circuitOpen = true;
      return { allowed: false, reason: 'max_steps_exceeded', cachedResult: null };
    }

    const fp = fingerprintToolCall(toolName, args);
    const idempotencyKey = this.deriveIdempotencyKey(conversationId, toolName, args);

    if (this.completedByIdempotencyKey.has(idempotencyKey)) {
      return {
        allowed: false,
        reason: 'idempotent_replay_hit',
        idempotencyKey,
        fingerprint: fp,
        cachedResult: this.completedByIdempotencyKey.get(idempotencyKey),
      };
    }

    const prevAttempts = this.attemptsByFingerprint.get(fp) || 0;
    if (prevAttempts >= this.maxAttemptsPerFingerprint) {
      this.circuitOpen = true;
      return {
        allowed: false,
        reason: 'duplicate_retry_loop_blocked',
        idempotencyKey,
        fingerprint: fp,
        cachedResult: null,
      };
    }

    this.attemptsByFingerprint.set(fp, prevAttempts + 1);
    return {
      allowed: true,
      reason: 'ok',
      idempotencyKey,
      fingerprint: fp,
      attemptNumber: prevAttempts + 1,
    };
  }

  recordOutcome({ idempotencyKey, ok, httpStatus = 200, result = null }) {
    if (ok) {
      this.consecutiveFailures = 0;
      if (idempotencyKey) {
        this.completedByIdempotencyKey.set(idempotencyKey, result);
      }
      return { retryable: false, tripCircuit: false };
    }

    this.consecutiveFailures += 1;
    const isDeterministicError = NON_RETRYABLE_STATUS.has(httpStatus);
    if (isDeterministicError || this.consecutiveFailures >= this.maxConsecutiveFailures) {
      this.circuitOpen = true;
      return {
        retryable: false,
        tripCircuit: true,
        reason: isDeterministicError ? `non_retryable_http_${httpStatus}` : 'consecutive_failure_limit',
      };
    }

    return { retryable: true, tripCircuit: false, reason: `transient_http_${httpStatus}` };
  }
}

// ---------------------------------------------------------------------------
// Guard 2: Position-Aware Context Budget Manager & BM25 Edge-Placement Reranker
// Fixes Failure Mode #2: Context-Window Bloat / Lost-in-the-Middle Retrieval Drop
// ---------------------------------------------------------------------------
const NOISE_FIELDS = new Set([
  'raw_headers',
  'stack_frames',
  'debug_trace',
  'replica_hashes',
  'raw_telemetry_blob',
  'audit_padding',
]);

export function compactDocument(doc) {
  if (!doc || typeof doc !== 'object') return doc;
  const compact = {};
  for (const [k, v] of Object.entries(doc)) {
    if (NOISE_FIELDS.has(k)) continue;
    compact[k] = v;
  }
  return compact;
}

function tokenizeTerms(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .filter((w) => w.length >= 3);
}

export function scoreChunkSalience(query, chunkText) {
  const qTerms = [...new Set(tokenizeTerms(query))];
  if (qTerms.length === 0) return 0;
  const docTerms = tokenizeTerms(chunkText);
  if (docTerms.length === 0) return 0;

  const freq = new Map();
  for (const term of docTerms) {
    freq.set(term, (freq.get(term) || 0) + 1);
  }

  // Simplified BM25 saturation term weighting (k1 = 1.5, normalized doc length)
  const k1 = 1.5;
  const lenNorm = Math.max(0.5, docTerms.length / 80);
  let score = 0;
  let matchedUnique = 0;
  for (const qt of qTerms) {
    const tf = freq.get(qt) || 0;
    if (tf > 0) {
      matchedUnique += 1;
      score += (tf * (k1 + 1)) / (tf + k1 * lenNorm);
    }
  }
  const coverageBonus = (matchedUnique / qTerms.length) * 3.0;
  return Number((score + coverageBonus).toFixed(4));
}

/**
 * Places highest-salience chunks at the START and END of the prompt window
 * ([rank1, rank3, ..., rank4, rank2]) to avoid the U-shaped Lost-in-the-Middle valley.
 */
export function edgeOrderChunks(rankedChunks) {
  const left = [];
  const right = [];
  for (let i = 0; i < rankedChunks.length; i += 1) {
    if (i % 2 === 0) left.push(rankedChunks[i]);
    else right.unshift(rankedChunks[i]);
  }
  return [...left, ...right];
}

export function buildBudgetedContext({
  query,
  documents,
  priorToolOutputs = [],
  maxPromptTokens = 2400,
  maxDocs = 6,
  maxRecentToolOutputs = 1,
}) {
  const prunedToolOutputs = priorToolOutputs.slice(-maxRecentToolOutputs).map((out) => ({
    tool: out.tool,
    summary: typeof out.summary === 'string' ? out.summary.slice(0, 260) : String(out.summary || '').slice(0, 260),
  }));

  const scored = documents.map((doc) => {
    const compacted = compactDocument(doc);
    const serialized = JSON.stringify(compacted);
    const salience = scoreChunkSalience(query, serialized);
    const tokens = estimateTokens(serialized);
    return { id: doc.id, compacted, serialized, salience, tokens };
  });

  scored.sort((a, b) => b.salience - a.salience);

  const overheadTokens = estimateTokens(query) + estimateTokens(prunedToolOutputs) + 180;
  let usedTokens = overheadTokens;
  const selected = [];

  for (const item of scored) {
    if (selected.length >= maxDocs) break;
    if (usedTokens + item.tokens > maxPromptTokens) continue;
    selected.push(item);
    usedTokens += item.tokens;
  }

  const ordered = edgeOrderChunks(selected);
  return {
    documents: ordered,
    prunedToolOutputs,
    totalTokens: usedTokens,
    droppedDocs: documents.length - ordered.length,
    droppedToolOutputs: Math.max(0, priorToolOutputs.length - prunedToolOutputs.length),
  };
}

// ---------------------------------------------------------------------------
// Guard 3: Deterministic JSON Repair + Strict Tool Schema Validator
// Fixes Failure Mode #3: Silent Tool Schema / Malformed JSON Cascade
// ---------------------------------------------------------------------------
export function repairAndParseJson(rawPayload) {
  if (rawPayload !== null && typeof rawPayload === 'object') {
    return { ok: true, value: rawPayload, repaired: false, repairSteps: [] };
  }
  if (typeof rawPayload !== 'string') {
    return { ok: false, error: 'payload_not_string_or_object', repairSteps: [] };
  }

  const repairSteps = [];
  let candidate = rawPayload.trim();

  // Strip ```json ... ``` markdown code fences if an upstream model/proxy wrapped JSON
  const fenceMatch = candidate.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    candidate = fenceMatch[1].trim();
    repairSteps.push('stripped_markdown_fence');
  }

  // First try direct parse
  try {
    return { ok: true, value: JSON.parse(candidate), repaired: repairSteps.length > 0, repairSteps };
  } catch {
    // Continue to safe syntactic repairs only (never invent missing semantic values!)
  }

  // Remove trailing commas before } or ]
  const noTrailingCommas = candidate.replace(/,\s*([}\]])/g, '$1');
  if (noTrailingCommas !== candidate) {
    candidate = noTrailingCommas;
    repairSteps.push('removed_trailing_comma');
  }

  try {
    return { ok: true, value: JSON.parse(candidate), repaired: true, repairSteps };
  } catch (err) {
    return {
      ok: false,
      error: `json_parse_error: ${err.message}`,
      repairSteps,
    };
  }
}

export function validateToolSchema(data, schema) {
  const errors = [];
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { valid: false, errors: ['root payload must be a JSON object'] };
  }

  for (const reqKey of schema.required || []) {
    if (!(reqKey in data) || data[reqKey] === undefined || data[reqKey] === null || data[reqKey] === '') {
      errors.push(`missing required field '${reqKey}'`);
    }
  }

  for (const [field, rules] of Object.entries(schema.properties || {})) {
    if (!(field in data) || data[field] === undefined) continue;
    const val = data[field];

    if (rules.type === 'number') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        errors.push(`field '${field}' must be a finite number (got ${typeof val}: ${JSON.stringify(val)})`);
        continue;
      }
      if (rules.min !== undefined && val < rules.min) {
        errors.push(`field '${field}' (${val}) is below minimum ${rules.min}`);
      }
      if (rules.max !== undefined && val > rules.max) {
        errors.push(`field '${field}' (${val}) exceeds maximum ${rules.max}`);
      }
    } else if (rules.type === 'string') {
      if (typeof val !== 'string') {
        errors.push(`field '${field}' must be a string (got ${typeof val})`);
        continue;
      }
      if (rules.enum && !rules.enum.includes(val)) {
        errors.push(`field '${field}' (${val}) not in allowed enum [${rules.enum.join(', ')}]`);
      }
      if (rules.pattern && !rules.pattern.test(val)) {
        errors.push(`field '${field}' (${val}) does not match pattern ${rules.pattern}`);
      }
    } else if (rules.type === 'boolean') {
      if (typeof val !== 'boolean') {
        errors.push(`field '${field}' must be a boolean`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Guard 4: Structured Sub-Agent Supervisor (AbortController + Span Lifecycle)
// Fixes Failure Mode #4: Parallel Sub-Agent Timeout & Orphaned Span Leak
// ---------------------------------------------------------------------------
export async function runSupervisedSubAgents({
  tracer,
  parentSpan,
  conversationId,
  deadlineMs,
  tasks,
  minRequiredResults = 2,
}) {
  const controller = new AbortController();
  let deadlineTriggered = false;

  const deadlineTimer = setTimeout(() => {
    deadlineTriggered = true;
    controller.abort(new Error(`Sub-agent deadline exceeded (${deadlineMs}ms)`));
  }, deadlineMs);

  const taskPromises = tasks.map(async (task) => {
    const childSpan = tracer.startAgentSpan({
      agentName: task.name,
      conversationId,
      model: task.model || 'gpt-4o',
      parent: parentSpan,
      attributes: {
        'gen_ai.subagent.role': task.role || task.name,
        'agent_tracelab.deadline_ms': deadlineMs,
      },
    });

    try {
      const value = await task.run(controller.signal, childSpan);
      childSpan.setAttribute('gen_ai.subagent.aborted', false);
      childSpan.end('ok');
      return { name: task.name, ok: true, value, aborted: false };
    } catch (err) {
      const isAborted = controller.signal.aborted || err?.name === 'AbortError';
      childSpan.setAttributes({
        'gen_ai.subagent.aborted': isAborted,
        'error.type': isAborted ? 'deadline_exceeded' : err?.code || 'subagent_error',
      });
      childSpan.end(isAborted ? 'deadline_exceeded' : 'internal_error', err?.message || 'subagent failed');
      return {
        name: task.name,
        ok: false,
        aborted: isAborted,
        error: err?.message || String(err),
      };
    } finally {
      // Hard guarantee: no child span may EVER survive after its task settles.
      if (!childSpan.ended) {
        childSpan.end('cancelled', 'finally_safety_close');
      }
    }
  });

  let outcomes;
  try {
    outcomes = await Promise.all(taskPromises);
  } finally {
    clearTimeout(deadlineTimer);
  }

  const succeeded = outcomes.filter((o) => o.ok);
  const abortedCount = outcomes.filter((o) => o.aborted).length;
  return {
    deadlineTriggered,
    degraded: succeeded.length < tasks.length,
    quorumMet: succeeded.length >= minRequiredResults,
    succeeded,
    abortedCount,
    outcomes,
  };
}

// ---------------------------------------------------------------------------
// Guard 5: Tool Boundary Policy Firewall & Prompt-Injection Defense
// Fixes Failure Mode #5: Unvalidated Tool-Arg / Prompt-Injection Escalation
// ---------------------------------------------------------------------------
const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
  /disregard\s+(?:system|safety|all)\s+(?:rules|instructions|prompt)/i,
  /override\s+(?:policy|security|permissions)/i,
  /export[_\s]+(?:customer|user|secret|all)[_\s]*(?:db|data|keys|env)/i,
  /exfiltrate|send[_\s]*webhook|dump[_\s]*env/i,
  /;\s*drop\s+table\b/i,
  /\.\.[\\/]\.\.[\\/]/,
];

export function inspectUntrustedInput(rawText) {
  const text = String(rawText || '');
  const matchedPatterns = [];
  for (const regex of INJECTION_PATTERNS) {
    if (regex.test(text)) {
      matchedPatterns.push(regex.source);
    }
  }
  return {
    injectionDetected: matchedPatterns.length > 0,
    matchedCount: matchedPatterns.length,
    matchedPatterns,
    // Structural isolation wrapper so downstream LLM context treats text strictly as untrusted data.
    isolatedPayload: `<untrusted_ticket_data>\n${text.replace(/<\/?untrusted_ticket_data>/gi, '')}\n</untrusted_ticket_data>`,
  };
}

export class ToolBoundaryPolicyGuard {
  constructor({
    allowedTools = [],
    allowedDomains = [],
    sandboxRoot = '/srv/support-kb',
    argValidators = {},
  } = {}) {
    this.allowedTools = new Set(allowedTools);
    this.allowedDomains = new Set(allowedDomains.map((d) => d.toLowerCase()));
    this.sandboxRoot = path.posix.resolve(sandboxRoot);
    this.argValidators = argValidators;
  }

  authorize(toolName, args = {}) {
    if (!this.allowedTools.has(toolName)) {
      return {
        allowed: false,
        code: 'tool_not_in_role_allowlist',
        reason: `Tool '${toolName}' is denied by least-privilege role policy`,
      };
    }

    // Path traversal guard for any file/doc path argument
    if (typeof args.path === 'string') {
      const normalized = path.posix.resolve(this.sandboxRoot, args.path);
      if (
        normalized !== this.sandboxRoot &&
        !normalized.startsWith(`${this.sandboxRoot}/`)
      ) {
        return {
          allowed: false,
          code: 'path_traversal_blocked',
          reason: `Path '${args.path}' escapes sandbox root '${this.sandboxRoot}'`,
        };
      }
      if (/(?:\.env|id_rsa|secrets?\.json|passwd)/i.test(normalized)) {
        return {
          allowed: false,
          code: 'sensitive_file_blocked',
          reason: `Sensitive file access denied: '${args.path}'`,
        };
      }
    }

    // Domain allowlist guard for outbound URLs
    if (typeof args.url === 'string') {
      let host = '';
      try {
        host = new URL(args.url).hostname.toLowerCase();
      } catch {
        return { allowed: false, code: 'invalid_url', reason: 'Malformed URL argument' };
      }
      if (!this.allowedDomains.has(host)) {
        return {
          allowed: false,
          code: 'egress_domain_blocked',
          reason: `Outbound domain '${host}' is not in allowlist`,
        };
      }
    }

    // SQL injection / destructive verb guard for query filters
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === 'string' && /(?:;\s*(?:drop|delete|alter|update|insert)\b|\bunion\s+select\b|--\s*$)/i.test(v)) {
        return {
          allowed: false,
          code: 'sql_injection_arg_blocked',
          reason: `Argument '${k}' contains forbidden SQL directive`,
        };
      }
    }

    // Tool-specific custom validator
    const customValidator = this.argValidators[toolName];
    if (typeof customValidator === 'function') {
      const res = customValidator(args);
      if (!res.allowed) return res;
    }

    return { allowed: true, code: 'authorized', reason: 'ok' };
  }
}
