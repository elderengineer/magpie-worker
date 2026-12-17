export class ActorHttpError extends Error {
  constructor(code, message, status = null) {
    super(message);
    this.name = 'ActorHttpError';
    this.code = code;
    this.status = status;
  }
}

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const FALLBACK_ELIGIBLE_STATUSES = new Set([429, 502, 503, 504]);

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ActorHttpError('CANCELLED', 'Cancelled during retry backoff'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new ActorHttpError('CANCELLED', 'Cancelled during retry backoff'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const seconds = Number(headerVal);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(15000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(headerVal);
  if (!Number.isNaN(dateMs)) {
    return Math.min(15000, Math.max(0, dateMs - Date.now()));
  }
  return null;
}

async function readEventStream(
  res,
  { model, resetIdleTimer, emitProgress, getReader, signal, isTimedOut },
) {
  if (!res.body?.getReader) {
    throw new ActorHttpError(
      'INVALID_RESPONSE',
      `Streaming response from ${model} has no readable body`,
    );
  }

  const localReader = res.body.getReader();
  getReader?.(localReader);
  const decoder = new TextDecoder();
  let buffer = '';
  let streamDone = false;

  // Assembly state
  let textContent = '';
  let sawText = false;
  let sawAnyOutput = false;
  const toolCallsByIndex = new Map();
  let usage = null;
  let usedModel = model;
  let finishReason = null;

  function upsertToolCall(deltaTc) {
    const idx = Number.isInteger(deltaTc?.index) ? deltaTc.index : toolCallsByIndex.size;
    let existing = toolCallsByIndex.get(idx);
    if (!existing) {
      existing = { id: '', type: 'function', function: { name: '', arguments: '' } };
      toolCallsByIndex.set(idx, existing);
    }
    if (deltaTc.id) existing.id = deltaTc.id;
    if (deltaTc.type) existing.type = deltaTc.type;
    if (deltaTc.function?.name) existing.function.name += deltaTc.function.name;
    if (deltaTc.function?.arguments) existing.function.arguments += deltaTc.function.arguments;
  }

  function handleLine(rawLine) {
    resetIdleTimer();
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith(':')) {
      // SSE comment / keep-alive — idle timer already reset above.
      return;
    }
    if (!line.startsWith('data:')) {
      return;
    }
    let data = line.slice(5);
    if (data.startsWith(' ')) data = data.slice(1);
    if (data.trim() === '[DONE]') {
      streamDone = true;
      return;
    }
    if (!data) return;

    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      // Tolerate malformed/partial SSE payloads rather than failing the whole stream.
      return;
    }

    if (chunk?.error) {
      const statusCode = Number(chunk.error.code) || 502;
      const msg = chunk.error.message || JSON.stringify(chunk.error);
      throw new ActorHttpError(
        'HTTP_ERROR',
        `HTTP ${statusCode} SSE error from ${model}: ${msg}`,
        statusCode,
      );
    }

    if (chunk?.model) usedModel = chunk.model;
    if (chunk?.usage) usage = chunk.usage;

    const choice = chunk?.choices?.[0];
    if (choice?.finish_reason != null) {
      finishReason = choice.finish_reason;
      sawAnyOutput = true;
    }

    const delta = choice?.delta;
    if (!delta) return;

    if (delta.reasoning_content || delta.reasoning) {
      sawAnyOutput = true;
      emitProgress('reasoning');
    }
    if (typeof delta.content === 'string' && delta.content) {
      sawText = true;
      sawAnyOutput = true;
      textContent += delta.content;
      emitProgress('generating_text');
    }
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      sawAnyOutput = true;
      for (const deltaTc of delta.tool_calls) {
        upsertToolCall(deltaTc);
      }
      emitProgress('generating_tool_call');
    }
  }

  function throwIfStreamAborted() {
    // A reader cancelled by the idle/total watchdog resolves read() as done;
    // that is a stall, not a clean EOF, and must not return a partial message.
    if (isTimedOut?.()) {
      throw new ActorHttpError(
        'STALLED_API',
        `Model request stalled during streaming from ${model} (idle/total timeout)`,
      );
    }
    if (signal?.aborted) {
      throw new ActorHttpError('CANCELLED', 'Actor run was cancelled');
    }
  }

  try {
    while (!streamDone) {
      const { done, value } = await localReader.read();
      if (done) {
        throwIfStreamAborted();
        break;
      }
      if (value && value.byteLength > 0) {
        resetIdleTimer();
        buffer += decoder.decode(value, { stream: true });
      }

      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        handleLine(line);
        if (streamDone) break;
      }
      if (streamDone) break;
    }

    throwIfStreamAborted();

    // Final flush for any trailing partial line(s).
    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const line of buffer.split('\n')) {
        handleLine(line);
        if (streamDone) break;
      }
      buffer = '';
    }

    if (!streamDone && !sawAnyOutput) {
      throw new ActorHttpError(
        'INVALID_RESPONSE',
        `SSE stream from ${model} ended without output or [DONE]`,
      );
    }
  } finally {
    try {
      await localReader.cancel();
    } catch {
      // Already closed/cancelled.
    }
    try {
      localReader.releaseLock();
    } catch {
      // Lock may already be released.
    }
  }

  const toolCalls = [...toolCallsByIndex.entries()].sort(([a], [b]) => a - b).map(([, tc]) => tc);

  const hasToolCalls = toolCalls.length > 0;
  const message = {
    role: 'assistant',
    content: !sawText && hasToolCalls ? null : textContent,
  };
  if (hasToolCalls) {
    message.tool_calls = toolCalls;
  }

  return { message, usage, usedModel, finishReason };
}

async function singleAttempt({
  url,
  apiKey,
  model,
  messages,
  tools,
  signal,
  timeoutMs,
  idleTimeoutMs,
  totalTimeoutMs,
  stream,
  onProgress,
  sessionId,
  extraBody,
  extraHeaders,
}) {
  if (signal?.aborted) {
    throw new ActorHttpError('CANCELLED', 'Actor run was cancelled');
  }

  const rawIdleMs = idleTimeoutMs ?? timeoutMs ?? 25000;
  const effectiveIdleMs = Math.max(50, Number(rawIdleMs) || 25000);
  const rawTotalMs = totalTimeoutMs ?? Math.max(effectiveIdleMs * 4, 300000);
  const effectiveTotalMs = Math.max(50, Number(rawTotalMs) || 300000);

  const controller = new AbortController();
  let timedOut = false;
  let stallMessage = null;
  let reader = null;
  let idleTimer = null;
  let totalTimer = null;

  const emitProgress = (phase) => {
    if (!phase) return;
    try {
      onProgress?.({ phase });
    } catch {
      // Progress callbacks must never break the request.
    }
  };

  const cancelReaderSafely = () => {
    if (!reader) return;
    // Unblock a pending read even if abort alone does not settle it.
    try {
      void reader.cancel().catch(() => {});
    } catch {
      // Reader may already be released/cancelled.
    }
  };

  const fireTimeout = (message) => {
    if (timedOut) return;
    timedOut = true;
    stallMessage = message;
    controller.abort(new Error(message));
    cancelReaderSafely();
  };

  const resetIdleTimer = () => {
    if (timedOut) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      fireTimeout(
        `Model request stalled or timed out: no data received for ${effectiveIdleMs}ms (idle timeout, model ${model})`,
      );
    }, effectiveIdleMs);
  };

  totalTimer = setTimeout(() => {
    fireTimeout(
      `Model request stalled or timed out after ${effectiveTotalMs}ms (total timeout, model ${model})`,
    );
  }, effectiveTotalMs);

  resetIdleTimer();

  function onCallerAbort() {
    controller.abort(signal.reason ?? new Error('Cancelled'));
    cancelReaderSafely();
  }
  signal?.addEventListener('abort', onCallerAbort, { once: true });

  try {
    emitProgress('waiting_api');
    const headers = {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(sessionId ? { 'x-session-id': sessionId } : {}),
      ...extraHeaders,
    };

    const body = {
      ...(extraBody && typeof extraBody === 'object' ? extraBody : {}),
      model,
      messages,
      ...(stream !== false ? { stream: true } : {}),
      ...(tools && tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
    };

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    // Headers arrived: restart the idle window so body streaming gets a fresh budget.
    resetIdleTimer();

    const contentType = res.headers.get('content-type') || '';

    if (res.ok && contentType.includes('text/event-stream')) {
      const assembled = await readEventStream(res, {
        model,
        resetIdleTimer,
        emitProgress,
        signal,
        isTimedOut: () => timedOut,
        getReader: (r) => {
          reader = r;
        },
      });
      return assembled;
    }

    const rawText = await res.text();
    resetIdleTimer();
    if (!res.ok) {
      let detail = rawText.slice(0, 400);
      try {
        const parsed = JSON.parse(rawText);
        if (parsed?.error?.message) detail = parsed.error.message;
      } catch {
        // Keep raw snippet
      }
      const err = new ActorHttpError(
        'HTTP_ERROR',
        `HTTP ${res.status} from ${model}: ${detail}`,
        res.status,
      );
      err.retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
      throw err;
    }

    let payload;
    try {
      payload = JSON.parse(rawText);
    } catch (err) {
      throw new ActorHttpError('INVALID_RESPONSE', `Malformed JSON response: ${err.message}`);
    }

    const choice = payload?.choices?.[0];
    if (!choice?.message) {
      throw new ActorHttpError(
        'INVALID_RESPONSE',
        `Missing choices[0].message in response from ${model}`,
      );
    }

    return {
      message: choice.message,
      usage: payload.usage ?? null,
      usedModel: payload.model || model,
      finishReason: choice.finish_reason ?? null,
    };
  } catch (err) {
    if (err instanceof ActorHttpError) throw err;
    if (signal?.aborted) {
      throw new ActorHttpError('CANCELLED', 'Actor run was cancelled');
    }
    if (timedOut || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      throw new ActorHttpError(
        'STALLED_API',
        stallMessage ||
          `Model request stalled or timed out after ${effectiveTotalMs}ms (total timeout, model ${model})`,
      );
    }
    throw new ActorHttpError('HTTP_ERROR', `Network failure calling ${model}: ${err.message}`);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (totalTimer) clearTimeout(totalTimer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * Calls an OpenAI-compatible Chat Completions endpoint with timeout, retry backoff,
 * and optional fallback model on 429/503 exhaustion.
 */
export async function callChatCompletion({
  baseUrl = 'http://127.0.0.1:3425/v1',
  apiKey = '',
  model,
  fallbackModel = '',
  messages,
  tools = [],
  signal,
  timeoutMs,
  idleTimeoutMs,
  totalTimeoutMs,
  stream,
  onProgress,
  maxRetries = 3,
  backoffBaseMs = 500,
  sessionId = null,
  extraBody = null,
  extraHeaders = {},
}) {
  if (!model) {
    throw new ActorHttpError('INVALID_RESPONSE', 'No actor model configured');
  }
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  const attempts = Math.max(0, Number(maxRetries) || 0) + 1;

  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await singleAttempt({
        url,
        apiKey,
        model,
        messages,
        tools,
        signal,
        timeoutMs,
        idleTimeoutMs,
        totalTimeoutMs,
        stream,
        onProgress,
        sessionId,
        extraBody,
        extraHeaders,
      });
    } catch (err) {
      lastErr = err;
      if (err.code === 'CANCELLED' || err.code === 'INVALID_RESPONSE') {
        throw err;
      }
      const isTransientStallOrNetwork =
        err.code === 'STALLED_API' || (err.code === 'HTTP_ERROR' && err.status === null);
      const isRetryableStatus = err.status !== null && RETRYABLE_STATUSES.has(err.status);
      const maxAllowedAttempt = isTransientStallOrNetwork
        ? Math.min(1, attempts - 1)
        : attempts - 1;
      if ((!isRetryableStatus && !isTransientStallOrNetwork) || attempt >= maxAllowedAttempt) {
        break;
      }
      const jitter = Math.floor(Math.random() * 150);
      const expDelay = Math.min(10000, backoffBaseMs * 2 ** attempt + jitter);
      const waitMs =
        err.retryAfterMs !== null && err.retryAfterMs !== undefined ? err.retryAfterMs : expDelay;
      await sleep(waitMs, signal);
    }
  }

  const fallbackEligible =
    lastErr?.code === 'STALLED_API' ||
    (lastErr?.code === 'HTTP_ERROR' && lastErr?.status === null) ||
    (lastErr?.status !== null && FALLBACK_ELIGIBLE_STATUSES.has(lastErr.status));

  if (fallbackModel && fallbackModel !== model && fallbackEligible) {
    return singleAttempt({
      url,
      apiKey,
      model: fallbackModel,
      messages,
      tools,
      signal,
      timeoutMs,
      idleTimeoutMs,
      totalTimeoutMs,
      stream,
      onProgress,
      sessionId,
      extraBody,
      extraHeaders,
    });
  }

  throw lastErr;
}
