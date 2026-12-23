import type { AIClientHooks } from "../types/telemetry.js";

/**
 * Minimal duck-typed OpenTelemetry Span interface compatible with `@opentelemetry/api`.
 * Zero runtime dependency on `@opentelemetry/*`.
 */
export interface OTelSpanLike {
  setAttribute(key: string, value: string | number | boolean): unknown;
  recordException?(error: unknown): unknown;
  setStatus?(status: { code: number; message?: string }): unknown;
  end(): void;
}

/**
 * Minimal duck-typed OpenTelemetry Tracer interface compatible with `@opentelemetry/api`.
 */
export interface OTelTracerLike {
  startSpan(
    name: string,
    options?: { attributes?: Record<string, string | number | boolean> }
  ): OTelSpanLike;
}

/**
 * Minimal duck-typed OpenTelemetry Counter interface compatible with `@opentelemetry/api`.
 */
export interface OTelCounterLike {
  add(value: number, attributes?: Record<string, string | number | boolean>): void;
}

/**
 * Minimal duck-typed OpenTelemetry Histogram interface compatible with `@opentelemetry/api`.
 */
export interface OTelHistogramLike {
  record(value: number, attributes?: Record<string, string | number | boolean>): void;
}

/**
 * Minimal duck-typed OpenTelemetry Meter interface compatible with `@opentelemetry/api`.
 */
export interface OTelMeterLike {
  createCounter(name: string, options?: { description?: string; unit?: string }): OTelCounterLike;
  createHistogram(
    name: string,
    options?: { description?: string; unit?: string }
  ): OTelHistogramLike;
}

export interface CreateOTelHooksOptions {
  /** Optional OpenTelemetry tracer (e.g. `trace.getTracer("my-app")`). */
  tracer?: OTelTracerLike;
  /** Optional OpenTelemetry meter (e.g. `metrics.getMeter("my-app")`). */
  meter?: OTelMeterLike;
  /** Metric/span name prefix. Defaults to `"ai_session"`. */
  prefix?: string;
}

const OTEL_STATUS_ERROR = 2;

function safeCall(fn: () => void): void {
  try {
    fn();
  } catch {
    // Telemetry must never break active SDK calls
  }
}

/**
 * Creates fail-open `AIClientHooks` backed by any `@opentelemetry/api`-compatible
 * `Tracer` and/or `Meter` without adding any runtime dependency to `ai-session`.
 */
export function createOTelHooks(options: CreateOTelHooksOptions): AIClientHooks {
  const prefix = (options.prefix ?? "ai_session").replace(/\.+$/, "");
  const tracer = options.tracer;
  const meter = options.meter;

  const requestsCounter = meter?.createCounter(`${prefix}.requests`, {
    description: "Total AI session requests completed",
  });
  const errorsCounter = meter?.createCounter(`${prefix}.errors`, {
    description: "Total AI session requests failed",
  });
  const tokensCounter = meter?.createCounter(`${prefix}.tokens`, {
    description: "Total LLM tokens consumed",
  });
  const retriesCounter = meter?.createCounter(`${prefix}.retries`, {
    description: "Total provider HTTP retries",
  });
  const failoversCounter = meter?.createCounter(`${prefix}.failovers`, {
    description: "Total load-balancer target failovers",
  });
  const cacheHitsCounter = meter?.createCounter(`${prefix}.cache_hits`, {
    description: "Total ResponseCache hits",
  });
  const compactionsCounter = meter?.createCounter(`${prefix}.compactions`, {
    description: "Total context compactions triggered",
  });
  const toolCallsCounter = meter?.createCounter(`${prefix}.tool_calls`, {
    description: "Total tool executions",
  });
  const durationHistogram = meter?.createHistogram(`${prefix}.request.duration_ms`, {
    description: "AI session request duration in milliseconds",
    unit: "ms",
  });

  // Track active spans by exact requestId when available, falling back to a
  // per-(userId, sessionId, streaming) FIFO queue for backwards compatibility.
  const activeSpansById = new Map<string, OTelSpanLike>();
  const activeSpans = new Map<string, OTelSpanLike[]>();
  const spanKey = (userId: string | undefined, sessionId: string | undefined, streaming: boolean) =>
    `${userId ?? ""}\0${sessionId ?? ""}\0${streaming ? "1" : "0"}`;

  const popSpan = (
    requestId: string | undefined,
    userId: string | undefined,
    sessionId: string | undefined,
    streaming: boolean
  ): OTelSpanLike | undefined => {
    if (requestId !== undefined) {
      const exact = activeSpansById.get(requestId);
      if (exact) {
        activeSpansById.delete(requestId);
        return exact;
      }
    }
    const key = spanKey(userId, sessionId, streaming);
    const list = activeSpans.get(key);
    if (!list || list.length === 0) return undefined;
    const span = list.shift();
    if (list.length === 0) activeSpans.delete(key);
    return span;
  };

  return {
    onRequestStart: (e) =>
      safeCall(() => {
        if (!tracer) return;
        const attrs: Record<string, string | number | boolean> = {
          "gen_ai.system": e.protocol,
          [`${prefix}.streaming`]: e.streaming,
          [`${prefix}.message_count`]: e.messageCount,
        };
        if (e.model) attrs["gen_ai.request.model"] = e.model;
        if (e.userId) attrs[`${prefix}.user_id`] = e.userId;
        if (e.sessionId) attrs[`${prefix}.session_id`] = e.sessionId;
        if (e.requestId) attrs[`${prefix}.request_id`] = e.requestId;

        const span = tracer.startSpan(e.streaming ? `${prefix}.chat_stream` : `${prefix}.chat`, {
          attributes: attrs,
        });
        if (e.requestId !== undefined) {
          activeSpansById.set(e.requestId, span);
        } else {
          const key = spanKey(e.userId, e.sessionId, e.streaming);
          const list = activeSpans.get(key) ?? [];
          list.push(span);
          activeSpans.set(key, list);
        }
      }),

    onRequestEnd: (e) =>
      safeCall(() => {
        const attrs: Record<string, string | number | boolean> = {
          "gen_ai.system": e.protocol,
          [`${prefix}.streaming`]: e.streaming,
          [`${prefix}.cached`]: Boolean(e.cached),
          [`${prefix}.compacted`]: Boolean(e.compacted),
        };
        if (e.model) attrs["gen_ai.request.model"] = e.model;
        if (e.target?.baseUrl) attrs[`${prefix}.target_url`] = e.target.baseUrl;

        requestsCounter?.add(1, attrs);
        durationHistogram?.record(e.durationMs, attrs);
        if (e.usage?.promptTokens) {
          tokensCounter?.add(e.usage.promptTokens, { ...attrs, token_type: "input" });
        }
        if (e.usage?.completionTokens) {
          tokensCounter?.add(e.usage.completionTokens, { ...attrs, token_type: "output" });
        }
        if (e.usage?.cachedTokens) {
          tokensCounter?.add(e.usage.cachedTokens, { ...attrs, token_type: "cache_read" });
        }
        if (e.usage?.reasoningTokens) {
          tokensCounter?.add(e.usage.reasoningTokens, { ...attrs, token_type: "reasoning" });
        }

        const span = popSpan(e.requestId, e.userId, e.sessionId, e.streaming);
        if (span) {
          if (e.usage?.promptTokens !== undefined) {
            span.setAttribute("gen_ai.usage.input_tokens", e.usage.promptTokens);
          }
          if (e.usage?.completionTokens !== undefined) {
            span.setAttribute("gen_ai.usage.output_tokens", e.usage.completionTokens);
          }
          if (e.usage?.cachedTokens !== undefined) {
            span.setAttribute("gen_ai.usage.cache_read_input_tokens", e.usage.cachedTokens);
          }
          if (e.usage?.cacheCreationTokens !== undefined) {
            span.setAttribute("gen_ai.usage.cache_creation_input_tokens", e.usage.cacheCreationTokens);
          }
          if (e.usage?.reasoningTokens !== undefined) {
            span.setAttribute("gen_ai.usage.reasoning_tokens", e.usage.reasoningTokens);
          }
          if (e.target?.baseUrl) {
            span.setAttribute(`${prefix}.target_url`, e.target.baseUrl);
          }
          if (e.toolCallCount !== undefined) {
            span.setAttribute(`${prefix}.tool_calls`, e.toolCallCount);
          }
          span.setAttribute(`${prefix}.cached`, Boolean(e.cached));
          span.setAttribute(`${prefix}.compacted`, Boolean(e.compacted));
          span.end();
        }
      }),

    onRequestError: (e) =>
      safeCall(() => {
        const attrs: Record<string, string | number | boolean> = {
          "gen_ai.system": e.protocol,
          [`${prefix}.streaming`]: e.streaming,
        };
        if (e.model) attrs["gen_ai.request.model"] = e.model;

        errorsCounter?.add(1, attrs);
        durationHistogram?.record(e.durationMs, attrs);

        const span = popSpan(e.requestId, e.userId, e.sessionId, e.streaming);
        if (span) {
          span.recordException?.(e.error);
          span.setStatus?.({
            code: OTEL_STATUS_ERROR,
            message: e.error instanceof Error ? e.error.message : String(e.error),
          });
          span.end();
        }
      }),

    onRequestCancel: (e) =>
      safeCall(() => {
        const span = popSpan(e.requestId, e.userId, e.sessionId, e.streaming);
        if (span) {
          span.setAttribute(`${prefix}.canceled`, true);
          span.end();
        }
      }),

    onRetry: (e) =>
      safeCall(() => {
        retriesCounter?.add(1, {
          "gen_ai.system": e.protocol,
          reason: e.reason,
          ...(e.statusCode !== undefined ? { status_code: e.statusCode } : {}),
        });
      }),

    onFailover: (e) =>
      safeCall(() => {
        failoversCounter?.add(1, {
          "gen_ai.system": e.protocol,
          reason: e.reason,
          ...(e.statusCode !== undefined ? { status_code: e.statusCode } : {}),
        });
      }),

    onCacheHit: (e) =>
      safeCall(() => {
        cacheHitsCounter?.add(1, {
          "gen_ai.system": e.protocol,
          [`${prefix}.streaming`]: e.streaming,
        });
      }),

    onCompact: () =>
      safeCall(() => {
        compactionsCounter?.add(1);
      }),

    onToolCall: (e) =>
      safeCall(() => {
        toolCallsCounter?.add(1, {
          tool_name: e.toolName,
          ok: e.ok,
        });
      }),
  };
}
