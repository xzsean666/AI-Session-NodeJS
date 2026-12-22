import { describe, it, expect } from "vitest";
import {
  createOTelHooks,
  SQLiteStorage,
  SessionNotFoundError,
  type OTelMeterLike,
  type OTelSpanLike,
  type OTelTracerLike,
  type SessionData,
} from "../../src/index.js";

describe("OpenTelemetry Hooks Bridge (createOTelHooks)", () => {
  it("records request spans, error status, token counters, duration histogram, and lifecycle counters", () => {
    const spans: Array<{
      name: string;
      attrs: Record<string, string | number | boolean>;
      ended: boolean;
      status?: { code: number; message?: string };
      errors: unknown[];
    }> = [];
    const counters = new Map<string, Array<{ value: number; attrs?: Record<string, unknown> }>>();
    const histograms = new Map<string, Array<{ value: number; attrs?: Record<string, unknown> }>>();

    const tracer: OTelTracerLike = {
      startSpan(name, opts) {
        const rec = {
          name,
          attrs: { ...(opts?.attributes ?? {}) },
          ended: false,
          errors: [] as unknown[],
          status: undefined as { code: number; message?: string } | undefined,
        };
        spans.push(rec);
        const span: OTelSpanLike = {
          setAttribute(k, v) {
            rec.attrs[k] = v;
          },
          recordException(err) {
            rec.errors.push(err);
          },
          setStatus(s) {
            rec.status = s;
          },
          end() {
            rec.ended = true;
          },
        };
        return span;
      },
    };

    const meter: OTelMeterLike = {
      createCounter(name) {
        counters.set(name, []);
        return {
          add(value, attrs) {
            counters.get(name)!.push({ value, attrs });
          },
        };
      },
      createHistogram(name) {
        histograms.set(name, []);
        return {
          record(value, attrs) {
            histograms.get(name)!.push({ value, attrs });
          },
        };
      },
    };

    const hooks = createOTelHooks({ tracer, meter, prefix: "sdk" });

    hooks.onRequestStart?.({
      userId: "u1",
      sessionId: "s1",
      protocol: "openai",
      model: "gpt-4o",
      streaming: false,
      messageCount: 3,
    });
    hooks.onRequestEnd?.({
      userId: "u1",
      sessionId: "s1",
      protocol: "openai",
      model: "gpt-4o",
      streaming: false,
      durationMs: 120,
      usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
      cached: false,
      compacted: true,
      toolCallCount: 1,
      target: { index: 0, baseUrl: "https://api.example.com/v1" },
    });

    expect(spans[0].name).toBe("sdk.chat");
    expect(spans[0].ended).toBe(true);
    expect(spans[0].attrs["gen_ai.usage.input_tokens"]).toBe(40);
    expect(spans[0].attrs["gen_ai.usage.output_tokens"]).toBe(20);
    expect(spans[0].attrs["sdk.tool_calls"]).toBe(1);
    expect(counters.get("sdk.requests")).toHaveLength(1);
    expect(counters.get("sdk.tokens")?.map((x) => x.value)).toEqual([40, 20]);
    expect(histograms.get("sdk.request.duration_ms")?.[0].value).toBe(120);

    // Error span recording
    hooks.onRequestStart?.({
      userId: "u1",
      sessionId: "s2",
      protocol: "anthropic",
      streaming: true,
      messageCount: 1,
    });
    hooks.onRequestError?.({
      userId: "u1",
      sessionId: "s2",
      protocol: "anthropic",
      streaming: true,
      durationMs: 45,
      error: new Error("boom"),
    });
    expect(spans[1].name).toBe("sdk.chat_stream");
    expect(spans[1].ended).toBe(true);
    expect(spans[1].status?.code).toBe(2);
    expect(spans[1].errors).toHaveLength(1);
    expect(counters.get("sdk.errors")).toHaveLength(1);

    hooks.onRetry?.({
      protocol: "openai",
      url: "https://x",
      attempt: 1,
      maxRetries: 2,
      delayMs: 100,
      reason: "http_status",
      statusCode: 503,
    });
    hooks.onFailover?.({
      protocol: "openai",
      fromIndex: 0,
      fromBaseUrl: "https://x",
      reason: "rate_limit",
      error: new Error("429"),
    });
    hooks.onCacheHit?.({ protocol: "openai", key: "k", streaming: false });
    hooks.onCompact?.({ userId: "u1", compactedMessages: 4, totalMessages: 8, summaryLength: 50 });
    hooks.onToolCall?.({
      round: 1,
      toolName: "weather",
      callId: "c1",
      durationMs: 12,
      ok: true,
    });
    expect(counters.get("sdk.retries")).toHaveLength(1);
    expect(counters.get("sdk.failovers")).toHaveLength(1);
    expect(counters.get("sdk.cache_hits")).toHaveLength(1);
    expect(counters.get("sdk.compactions")).toHaveLength(1);
    expect(counters.get("sdk.tool_calls")).toHaveLength(1);
  });

  it("stays fail-open if tracer throws", () => {
    const hooks = createOTelHooks({
      tracer: {
        startSpan() {
          throw new Error("otel exploded");
        },
      },
    });
    expect(() =>
      hooks.onRequestStart?.({
        protocol: "openai",
        streaming: false,
        messageCount: 1,
      })
    ).not.toThrow();
  });
});

describe("SQLiteStorage normalized ai_session_messages row table", () => {
  it("stores messages in ai_session_messages, keeps envelope light, supports O(delta) appendMessages, search, and legacy migration", async () => {
    const storage = new SQLiteStorage({ dbPath: ":memory:" });
    try {
      expect(storage.getSchemaVersion()).toBe(2);

      const session: SessionData = {
        userId: "u1",
        sessionId: "row-s",
        systemContext: "sys",
        messages: [
          { id: "m1", role: "user", content: "first question", createdAt: 100 },
          { id: "m2", role: "assistant", content: "first answer", createdAt: 101 },
        ],
        createdAt: 100,
        updatedAt: 101,
      };
      await storage.saveSession(session);
      expect(storage.getMessageRowCount("u1", "row-s")).toBe(2);

      // Envelope in ai_sessions does not duplicate messages
      const rawRow = storage
        .getRawDatabase()
        .prepare("SELECT data FROM ai_sessions WHERE user_id = ? AND session_id = ?")
        .get("u1", "row-s") as { data: string };
      expect(JSON.parse(rawRow.data).messages).toEqual([]);

      // Direct O(delta) append
      await storage.appendMessages("u1", "row-s", [
        { id: "m3", role: "user", content: "unique-needle-keyword", createdAt: 102 },
      ]);
      expect(storage.getMessageRowCount("u1", "row-s")).toBe(3);
      await expect(
        storage.appendMessages("u1", "missing", [
          { id: "x", role: "user", content: "nope", createdAt: 1 },
        ])
      ).rejects.toBeInstanceOf(SessionNotFoundError);

      // Search matches payloads stored in ai_session_messages
      const found = await storage.listSessions("u1", { search: "unique-needle-keyword" });
      expect(found).toHaveLength(1);
      expect(found[0].messages).toHaveLength(3);

      // Rollback/shrink cleanly replaces trailing rows
      session.messages = [{ id: "m1", role: "user", content: "first question", createdAt: 100 }];
      await storage.saveSession(session);
      expect(storage.getMessageRowCount("u1", "row-s")).toBe(1);

      // Legacy pre-v2 row fallback (messages only inside ai_sessions.data JSON)
      storage
        .getRawDatabase()
        .prepare(
          "INSERT INTO ai_sessions (user_id, session_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
        )
        .run(
          "u1",
          "legacy-s",
          JSON.stringify({
            userId: "u1",
            sessionId: "legacy-s",
            messages: [{ id: "leg1", role: "user", content: "legacy msg", createdAt: 50 }],
            createdAt: 50,
            updatedAt: 50,
          }),
          50,
          50
        );
      const legacy = await storage.loadSession("u1", "legacy-s");
      expect(legacy?.messages[0]?.content).toBe("legacy msg");

      // Saving legacy migrates messages into ai_session_messages
      await storage.saveSession(legacy!);
      expect(storage.getMessageRowCount("u1", "legacy-s")).toBe(1);

      // Delete removes both session and message rows
      expect(await storage.deleteSession("u1", "row-s")).toBe(true);
      expect(storage.getMessageRowCount("u1", "row-s")).toBe(0);
    } finally {
      storage.close();
    }
  });
});
