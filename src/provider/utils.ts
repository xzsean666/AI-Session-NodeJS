import {
  AuthenticationError,
  RateLimitError,
  ProviderError,
} from "../types/errors.js";
import type { ProviderConfig, ProviderChatRequest, ReasoningEffort, ReasoningSetting } from "../types/provider.js";
import type { AIClientHooks, Logger } from "../types/telemetry.js";
import { safeInvokeHook } from "../types/telemetry.js";

export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export interface ExtractedProviderOptions {
  customOptions: Record<string, unknown>;
  retries: number;
  retryDelayMs: number;
  timeoutMs: number;
}

export interface ToolPairableMessage {
  role: string;
  content?: unknown;
  toolCalls?: Array<{ id: string }>;
  toolCallId?: string;
}

function hasVisibleMessageContent(content: unknown): boolean {
  if (typeof content === "string") return content.length > 0;
  if (Array.isArray(content)) return content.length > 0;
  return content !== null && content !== undefined;
}

/**
 * Removes unmatched assistant `toolCalls` and orphaned `role: "tool"` outputs so
 * interrupted/partial tool rounds never poison subsequent upstream provider calls.
 * Preserves the exact original array reference when all tool calls are properly paired.
 */
export function sanitizeUnmatchedToolMessages<T extends ToolPairableMessage>(
  messages: readonly T[]
): T[] {
  const declaredIds = new Set<string>();
  const pairedIds = new Set<string>();
  let needsSanitize = false;

  for (const msg of messages) {
    if (msg.role === "assistant" && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      for (const tc of msg.toolCalls) {
        if (tc && typeof tc.id === "string" && tc.id.length > 0) {
          declaredIds.add(tc.id);
        } else {
          needsSanitize = true;
        }
      }
    } else if (msg.role === "tool") {
      const id = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
      if (id.length > 0 && declaredIds.has(id)) {
        pairedIds.add(id);
      } else {
        needsSanitize = true;
      }
    }
  }

  if (!needsSanitize && declaredIds.size === pairedIds.size) {
    return messages as T[];
  }

  const emittedCallIds = new Set<string>();
  const result: T[] = [];

  for (const msg of messages) {
    if (msg.role === "assistant" && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      const keptCalls = msg.toolCalls.filter(
        (tc) => tc && typeof tc.id === "string" && tc.id.length > 0 && pairedIds.has(tc.id)
      );
      if (keptCalls.length === msg.toolCalls.length) {
        for (const tc of keptCalls) emittedCallIds.add(tc.id);
        result.push(msg);
      } else if (keptCalls.length > 0) {
        for (const tc of keptCalls) emittedCallIds.add(tc.id);
        result.push({ ...msg, toolCalls: keptCalls });
      } else if (hasVisibleMessageContent(msg.content)) {
        result.push({ ...msg, toolCalls: undefined });
      }
      continue;
    }

    if (msg.role === "tool") {
      const id = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
      if (id.length > 0 && emittedCallIds.has(id)) {
        result.push(msg);
      }
      continue;
    }

    result.push(msg);
  }

  return result;
}

/**
 * Extracts SDK-internal request control options (`noCache`, `maxRetries`, `retryDelayMs`, `timeoutMs`)
 * so they are never leaked into upstream provider HTTP payloads.
 */
export function extractProviderRequestOptions(
  config: Pick<ProviderConfig, "customOptions">,
  request: Pick<ProviderChatRequest, "customOptions">
): ExtractedProviderOptions {
  const customOptions: Record<string, unknown> = {
    ...config.customOptions,
    ...request.customOptions,
  };
  delete customOptions.noCache;

  const retries =
    typeof customOptions.maxRetries === "number" ? customOptions.maxRetries : 2;
  const retryDelayMs =
    typeof customOptions.retryDelayMs === "number" ? customOptions.retryDelayMs : 1500;
  const timeoutMs =
    typeof customOptions.timeoutMs === "number"
      ? customOptions.timeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;

  delete customOptions.maxRetries;
  delete customOptions.retryDelayMs;
  delete customOptions.timeoutMs;

  return { customOptions, retries, retryDelayMs, timeoutMs };
}

export interface ResolvedReasoningSetting {
  enabled: boolean;
  effort?: ReasoningEffort;
  budgetTokens?: number;
}

/**
 * Normalizes a flexible `ReasoningSetting` (`boolean | ReasoningEffort | ReasoningOptions`)
 * into a canonical descriptor, or `undefined` when omitted (leaving provider defaults untouched).
 */
export function resolveReasoningSetting(
  setting?: ReasoningSetting
): ResolvedReasoningSetting | undefined {
  if (setting === undefined) return undefined;

  if (typeof setting === "boolean") {
    return setting
      ? { enabled: true }
      : { enabled: false, effort: "none", budgetTokens: 0 };
  }

  if (typeof setting === "string") {
    if (setting === "none") {
      return { enabled: false, effort: "none", budgetTokens: 0 };
    }
    return { enabled: true, effort: setting };
  }

  const enabled =
    setting.enabled !== undefined
      ? setting.enabled
      : setting.effort === "none" || setting.budgetTokens === 0
        ? false
        : true;

  if (!enabled) {
    return { enabled: false, effort: "none", budgetTokens: 0 };
  }

  return {
    enabled: true,
    effort: setting.effort && setting.effort !== "none" ? setting.effort : undefined,
    budgetTokens: setting.budgetTokens,
  };
}

/**
 * Maps a `ReasoningEffort` level to a sensible token budget for providers that require `budget_tokens`.
 */
export function reasoningEffortToBudgetTokens(effort?: ReasoningEffort): number {
  switch (effort) {
    case "none":
      return 0;
    case "low":
      return 1024;
    case "high":
      return 8192;
    case "medium":
    default:
      return 2048;
  }
}

/**
 * Parses HTTP error response from provider API and throws the corresponding typed error.
 */
export async function handleProviderHttpError(
  response: Response,
  protocol: string
): Promise<never> {
  let errorData: unknown;
  let errorMessage = `Provider "${protocol}" request failed with status ${response.status} ${response.statusText}`;

  try {
    const text = await response.text();
    if (text) {
      try {
        errorData = JSON.parse(text);
        if (typeof errorData === "object" && errorData !== null) {
          const errObj = errorData as Record<string, unknown>;
          if (typeof errObj.message === "string") {
            errorMessage = errObj.message;
          } else if (typeof errObj.error === "object" && errObj.error !== null) {
            const nested = errObj.error as Record<string, unknown>;
            if (typeof nested.message === "string") {
              errorMessage = nested.message;
            }
          }
        }
      } catch {
        errorData = text;
        errorMessage = `${errorMessage}: ${text}`;
      }
    }
  } catch {
    // ignore read error
  }

  const options = {
    statusCode: response.status,
    protocol,
    rawError: errorData,
  };

  if (response.status === 401 || response.status === 403) {
    throw new AuthenticationError(errorMessage, options);
  }

  if (response.status === 429) {
    throw new RateLimitError(errorMessage, options);
  }

  throw new ProviderError(errorMessage, options);
}

const SENSITIVE_QUERY_PARAMS = new Set([
  "key",
  "api_key",
  "apikey",
  "token",
  "access_token",
  "auth",
  "authorization",
  "sig",
  "signature",
  "x-api-key",
  "x-goog-api-key",
  "secret",
  "password",
  "client_secret",
]);

/**
 * Redacts sensitive query parameters (e.g. `key`, `api_key`, `token`, `sig`) and URL userinfo
 * (`username:password@`) from a URL before passing it to telemetry hooks, health snapshots, or logs.
 */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    let mutated = false;
    if (parsed.username) {
      parsed.username = "REDACTED";
      mutated = true;
    }
    if (parsed.password) {
      parsed.password = "REDACTED";
      mutated = true;
    }
    for (const param of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_PARAMS.has(param.toLowerCase())) {
        parsed.searchParams.set(param, "REDACTED");
        mutated = true;
      }
    }
    return mutated ? parsed.toString() : url;
  } catch {
    return url
      .replace(/(\/\/)[^/@\s]+@/g, "$1REDACTED@")
      .replace(
        /([?&](?:key|api_?key|token|access_token|auth|authorization|sig|signature|x-api-key|x-goog-api-key|secret|password|client_secret)=)[^&#]*/gi,
        "$1REDACTED"
      );
  }
}

/**
 * Safely appends a path suffix to a base URL while preserving existing query parameters
 * (e.g. Azure `?api-version=...` or Gemini `?key=...`).
 */
export function appendEndpointUrl(
  baseUrl: string,
  pathSuffix: string,
  ensureQuery?: Record<string, string>
): string {
  try {
    const parsed = new URL(baseUrl);
    const normalizedPath = parsed.pathname.replace(/\/+$/, "");
    if (!pathSuffix) {
      parsed.pathname = normalizedPath;
    } else if (pathSuffix.startsWith(":")) {
      parsed.pathname = `${normalizedPath}${pathSuffix}`;
    } else {
      const cleanSuffix = pathSuffix.startsWith("/") ? pathSuffix : `/${pathSuffix}`;
      parsed.pathname = `${normalizedPath}${cleanSuffix}`;
    }
    if (ensureQuery) {
      for (const [k, v] of Object.entries(ensureQuery)) {
        if (!parsed.searchParams.has(k)) {
          parsed.searchParams.set(k, v);
        }
      }
    }
    return parsed.toString();
  } catch {
    const hashIdx = baseUrl.indexOf("#");
    const hash = hashIdx >= 0 ? baseUrl.slice(hashIdx) : "";
    const withoutHash = hashIdx >= 0 ? baseUrl.slice(0, hashIdx) : baseUrl;
    const queryIdx = withoutHash.indexOf("?");
    const rawQuery = queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : "";
    const rawPath = (queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash).replace(/\/+$/, "");

    let nextPath = rawPath;
    if (pathSuffix) {
      if (pathSuffix.startsWith(":")) {
        nextPath = `${rawPath}${pathSuffix}`;
      } else {
        const cleanSuffix = pathSuffix.startsWith("/") ? pathSuffix : `/${pathSuffix}`;
        nextPath = `${rawPath}${cleanSuffix}`;
      }
    }

    const params = new URLSearchParams(rawQuery);
    if (ensureQuery) {
      for (const [k, v] of Object.entries(ensureQuery)) {
        if (!params.has(k)) {
          params.set(k, v);
        }
      }
    }
    const qs = params.toString();
    return `${nextPath}${qs ? `?${qs}` : ""}${hash}`;
  }
}

/**
 * Merges HTTP header records case-insensitively so later overrides replace earlier keys
 * regardless of casing (preventing duplicate `authorization`/`Authorization` headers).
 */
export function mergeHeaders(
  baseHeaders: Record<string, string>,
  ...overrideMaps: Array<Record<string, string> | undefined>
): Record<string, string> {
  const result: Record<string, string> = {};
  const keyByLower = new Map<string, string>();

  const applyMap = (map: Record<string, string> | undefined) => {
    if (!map) return;
    for (const [key, value] of Object.entries(map)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      const prevKey = keyByLower.get(lower);
      if (prevKey !== undefined && prevKey !== key) {
        delete result[prevKey];
      }
      keyByLower.set(lower, key);
      result[key] = value;
    }
  };

  applyMap(baseHeaders);
  for (const map of overrideMaps) {
    applyMap(map);
  }
  return result;
}

/**
 * Parse Retry-After header (seconds or HTTP date) to milliseconds.
 */
export function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec >= 0) {
    return sec * 1000;
  }
  const date = Date.parse(trimmed);
  if (!isNaN(date)) {
    const diff = date - Date.now();
    return diff > 0 ? diff : 0;
  }
  return undefined;
}

/**
 * Interruptible sleep that responds immediately to AbortSignal.
 */
export function sleepWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      return reject(err);
    }

    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      reject(err);
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ProviderRetryContext {
  protocol?: string;
  hooks?: AIClientHooks;
  logger?: Logger;
}

/**
 * Resilient fetch wrapper with automatic retry on transient errors (429 rate limit, 500/502/503/504)
 * and network connection drops with exponential backoff, jitter, connection release, and AbortSignal awareness.
 */
export async function fetchWithRetry(
  fetchFn: typeof fetch,
  url: string,
  options: RequestInit,
  maxRetries: number = 2,
  baseDelayMs: number = 1500,
  timeoutMs: number = 0,
  retryContext?: ProviderRetryContext
): Promise<Response> {
  let attempt = 0;
  while (true) {
    attempt++;
    let response: Response;
    let attemptController: AbortController | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;

    const cleanupTimeout = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (attemptController && options.signal) {
        options.signal.removeEventListener("abort", onCallerAbort);
      }
    };

    const onCallerAbort = () => {
      attemptController?.abort(options.signal?.reason);
    };

    let fetchOptions = options;
    if (timeoutMs > 0) {
      attemptController = new AbortController();
      if (options.signal) {
        if (options.signal.aborted) {
          const abortErr = new Error("The operation was aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        options.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        attemptController?.abort();
      }, timeoutMs);
      fetchOptions = { ...options, signal: attemptController.signal };
    }

    try {
      response = await fetchFn(url, fetchOptions);
      cleanupTimeout();
    } catch (err: unknown) {
      cleanupTimeout();
      if (timedOut) {
        const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`);
        timeoutErr.name = "TimeoutError";
        if (attempt <= maxRetries) {
          const delay = Math.min(baseDelayMs * Math.pow(1.5, attempt - 1), 10000) + Math.floor(Math.random() * 150);
          safeInvokeHook(retryContext?.hooks?.onRetry, {
            protocol: retryContext?.protocol ?? "unknown",
            url: redactUrl(url),
            attempt,
            maxRetries,
            delayMs: delay,
            reason: "timeout",
          });
          retryContext?.logger?.warn?.("Retrying provider request after timeout", {
            protocol: retryContext?.protocol,
            attempt,
            delayMs: delay,
          });
          await sleepWithSignal(delay, options.signal);
          continue;
        }
        throw timeoutErr;
      }
      if (err instanceof Error && err.name === "AbortError") {
        throw err;
      }
      if (options.signal?.aborted) {
        const abortErr = new Error("The operation was aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (attempt <= maxRetries) {
        const delay = Math.min(baseDelayMs * Math.pow(1.5, attempt - 1), 10000) + Math.floor(Math.random() * 150);
        safeInvokeHook(retryContext?.hooks?.onRetry, {
          protocol: retryContext?.protocol ?? "unknown",
          url: redactUrl(url),
          attempt,
          maxRetries,
          delayMs: delay,
          reason: "network_error",
        });
        retryContext?.logger?.warn?.("Retrying provider request after network error", {
          protocol: retryContext?.protocol,
          attempt,
          delayMs: delay,
        });
        await sleepWithSignal(delay, options.signal);
        continue;
      }
      throw err;
    }

    if (
      attempt <= maxRetries &&
      (response.status === 429 ||
        response.status === 500 ||
        response.status === 502 ||
        response.status === 503 ||
        response.status === 504 ||
        response.status === 529)
    ) {
      const retryAfterMs = parseRetryAfter(response.headers?.get?.("retry-after") ?? null);
      // Release underlying socket/body before retrying to prevent connection pool leaks
      try {
        await response.body?.cancel();
      } catch {
        // ignore cancel error
      }
      const delay = retryAfterMs !== undefined
        ? Math.min(retryAfterMs, 30000)
        : Math.min(baseDelayMs * Math.pow(1.5, attempt - 1), 10000) + Math.floor(Math.random() * 150);
      safeInvokeHook(retryContext?.hooks?.onRetry, {
        protocol: retryContext?.protocol ?? "unknown",
        url: redactUrl(url),
        attempt,
        maxRetries,
        delayMs: delay,
        statusCode: response.status,
        reason: "http_status",
      });
      retryContext?.logger?.warn?.("Retrying provider request after HTTP error", {
        protocol: retryContext?.protocol,
        statusCode: response.status,
        attempt,
        delayMs: delay,
      });
      await sleepWithSignal(delay, options.signal);
      continue;
    }
    return response;
  }
}

/**
 * Shared provider HTTP execution wrapper with retry, timeout, AbortSignal passthrough,
 * and typed `ProviderError` wrapping.
 */
export async function executeProviderFetch(
  fetchFn: typeof fetch,
  protocol: string,
  endpoint: string,
  options: RequestInit,
  retries: number,
  retryDelayMs: number,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
  retryContext?: ProviderRetryContext
): Promise<Response> {
  try {
    return await fetchWithRetry(fetchFn, endpoint, options, retries, retryDelayMs, timeoutMs, {
      protocol,
      ...retryContext,
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      throw err;
    }
    const detail =
      err instanceof Error && err.name === "TimeoutError"
        ? `Request timed out communicating with ${protocol} provider: ${err.message}`
        : `Network error communicating with ${protocol} provider`;
    throw new ProviderError(detail, {
      protocol,
      cause: err,
    });
  }
}

export interface SSEEvent {
  event?: string;
  data: string;
  id?: string;
}

/**
 * Async generator that reads an SSE ReadableStream and yields parsed SSEEvents.
 * Uses index-based newline slicing to avoid high-frequency regex allocations.
 */
export async function* iterateSSEEvents(
  stream: ReadableStream<Uint8Array>
): AsyncGenerator<SSEEvent, void, undefined> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let currentEvent: Partial<SSEEvent> = {};
  let completed = false;

  const parseLine = (rawLine: string): SSEEvent | undefined => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (line.trim() === "") {
      if (currentEvent.data !== undefined) {
        const emitted: SSEEvent = {
          data: currentEvent.data,
          event: currentEvent.event,
          id: currentEvent.id,
        };
        currentEvent = {};
        return emitted;
      }
      return undefined;
    }

    if (line.startsWith(":")) {
      // Comment line, ignore
      return undefined;
    }

    const colonIndex = line.indexOf(":");
    let field: string;
    let val: string;

    if (colonIndex === -1) {
      field = line;
      val = "";
    } else {
      field = line.slice(0, colonIndex);
      val = line.slice(colonIndex + 1);
      if (val.startsWith(" ")) {
        val = val.slice(1);
      }
    }

    if (field === "data") {
      currentEvent.data = currentEvent.data !== undefined ? `${currentEvent.data}\n${val}` : val;
    } else if (field === "event") {
      currentEvent.event = val;
    } else if (field === "id") {
      currentEvent.id = val;
    }
    return undefined;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }

      buffer += decoder.decode(value, { stream: true });

      let start = 0;
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n", start)) !== -1) {
        const emitted = parseLine(buffer.slice(start, newlineIndex));
        start = newlineIndex + 1;
        if (emitted) {
          yield emitted;
        }
      }
      if (start > 0) {
        buffer = buffer.slice(start);
      }
    }

    // Flush any remaining trailing UTF-8 bytes before final EOF parsing
    buffer += decoder.decode();

    if (buffer.length > 0) {
      let start = 0;
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n", start)) !== -1) {
        const emitted = parseLine(buffer.slice(start, newlineIndex));
        start = newlineIndex + 1;
        if (emitted) {
          yield emitted;
        }
      }
      if (start > 0) {
        buffer = buffer.slice(start);
      }
    }

    // Flush any remaining event or unterminated `data:` line when stream closes without a trailing blank line
    if (buffer.trim().length > 0) {
      const trimmed = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      if (trimmed.startsWith("data:")) {
        let val = trimmed.slice(5);
        if (val.startsWith(" ")) val = val.slice(1);
        currentEvent.data = currentEvent.data !== undefined ? `${currentEvent.data}\n${val}` : val;
      }
    }
    if (currentEvent.data !== undefined) {
      yield {
        data: currentEvent.data,
        event: currentEvent.event,
        id: currentEvent.id,
      };
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
