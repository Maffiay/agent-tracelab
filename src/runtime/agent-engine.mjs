import {
  DEFAULT_MODEL,
  MODEL_PRICING_PER_1M,
  estimateMessagesTokens,
  estimateTokens,
  calculateCostUsd,
} from './tokenizer.mjs';

/**
 * Core instrumented async helpers for AgentTraceLab scenarios.
 * Emits strict Sentry/OTel gen_ai.* span hierarchy:
 *   gen_ai.invoke_agent
 *     ├── gen_ai.chat
 *     └── gen_ai.execute_tool
 */

export function sleep(ms, signal = null, { unref = false } = {}) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Operation aborted');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (unref && typeof timer.unref === 'function') {
      timer.unref();
    }
    function onAbort() {
      clearTimeout(timer);
      const err = new Error(signal?.reason?.message || 'Operation aborted');
      err.name = 'AbortError';
      reject(err);
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Execute an instrumented LLM chat step (`gen_ai.chat`) with real token & cost accounting.
 */
export async function tracedChatStep({
  tracer,
  parentSpan,
  agentName,
  conversationId,
  model = DEFAULT_MODEL,
  messages,
  latencyMs = 4,
  signal = null,
  extraAttributes = {},
  produceCompletion,
}) {
  const provider = (MODEL_PRICING_PER_1M[model] || MODEL_PRICING_PER_1M[DEFAULT_MODEL]).provider;
  const inputTokens = estimateMessagesTokens(messages);

  const chatSpan = tracer.startChatSpan({
    model,
    provider,
    agentName,
    conversationId,
    parent: parentSpan,
    attributes: {
      'gen_ai.usage.input_tokens': inputTokens,
      'gen_ai.input.messages': JSON.stringify(
        messages.slice(-2).map((m) => ({
          role: m.role,
          content: String(m.content || '').slice(0, 180),
        }))
      ),
      ...extraAttributes,
    },
  });

  try {
    await sleep(latencyMs, signal);
    const completion = await produceCompletion();
    const outputTokens = estimateTokens(completion);
    const costUsd = calculateCostUsd(inputTokens, outputTokens, model);

    chatSpan.setAttributes({
      'gen_ai.usage.output_tokens': outputTokens,
      'gen_ai.usage.total_tokens': inputTokens + outputTokens,
      'gen_ai.response.finish_reasons': [completion.finishReason || 'stop'],
      'gen_ai.output.messages': JSON.stringify([
        { role: 'assistant', content: String(completion.content || completion.summary || '').slice(0, 180) },
      ]),
      'agent_tracelab.cost_usd': costUsd,
    });
    chatSpan.end('ok');

    return {
      completion,
      inputTokens,
      outputTokens,
      costUsd,
      span: chatSpan,
    };
  } catch (err) {
    chatSpan.setAttribute('error.type', err?.name === 'AbortError' ? 'deadline_exceeded' : err?.code || 'llm_error');
    chatSpan.end(err?.name === 'AbortError' ? 'deadline_exceeded' : 'internal_error', err?.message || 'chat failed');
    throw err;
  }
}

/**
 * Execute an instrumented tool invocation (`gen_ai.execute_tool`).
 */
export async function tracedToolStep({
  tracer,
  parentSpan,
  agentName,
  conversationId,
  toolName,
  toolArgs,
  latencyMs = 2,
  signal = null,
  extraAttributes = {},
  execute,
}) {
  const toolSpan = tracer.startToolSpan({
    toolName,
    agentName,
    conversationId,
    parent: parentSpan,
    attributes: {
      'gen_ai.tool.input': JSON.stringify(toolArgs ?? {}).slice(0, 240),
      ...extraAttributes,
    },
  });

  try {
    await sleep(latencyMs, signal);
    const result = await execute();
    const ok = result?.ok !== false;
    toolSpan.setAttributes({
      'gen_ai.tool.output': JSON.stringify(result ?? {}).slice(0, 240),
      ...(result?.httpStatus ? { 'http.response.status_code': result.httpStatus } : {}),
    });
    if (!ok) {
      toolSpan.setAttribute('error.type', result?.errorType || 'tool_error');
      toolSpan.end(result?.spanStatus || 'internal_error', result?.error || 'tool execution failed');
    } else {
      toolSpan.end('ok');
    }
    return { result, span: toolSpan };
  } catch (err) {
    toolSpan.setAttribute('error.type', err?.name === 'AbortError' ? 'deadline_exceeded' : err?.code || 'tool_exception');
    toolSpan.end(err?.name === 'AbortError' ? 'deadline_exceeded' : 'internal_error', err?.message || 'tool threw');
    throw err;
  }
}
