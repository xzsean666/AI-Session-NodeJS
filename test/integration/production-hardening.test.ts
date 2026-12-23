import { describe, it, expect, vi } from "vitest";
import {
  AIClient,
  CachedStorage,
  ConflictError,
  ContextManager,
  D1Storage,
  MemoryStorage,
  PostgresStorage,
  ProviderError,
  RedisStorage,
  Session,
  SQLiteStorage,
  type IProvider,
  type ProviderChatRequest,
  type ProviderChatResponse,
  type ProviderChunkResponse,
  type SessionData,
} from "../../src/index.js";

function makeSessionData(
  userId: string,
  sessionId: string,
  overrides: Partial<SessionData> = {}
): SessionData {
  const now = Date.now();
  return {
    userId,
    sessionId,
    messages: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeMockProvider(
  handler: (req: ProviderChatRequest) => Promise<ProviderChatResponse>
): IProvider {
  return {
    protocol: "openai",
    chat: handler,
    async chatStream(): Promise<AsyncIterable<ProviderChunkResponse>> {
      throw new Error("not used");
    },
  };
}

describe("Production Hardening Optimizations", () => {
  describe("ContextManager backwards budget truncation tool-pair safety", () => {
    it("pulls owning assistant(toolCalls) message back instead of emitting orphaned role: tool", async () => {
      const ctx = new ContextManager({
        maxContextTokens: 60,
        autoCompact: false,
      });

      const session = makeSessionData("u1", "s1", {
        messages: [
          { id: "m1", role: "user", content: "What is the weather in Tokyo?", createdAt: 1 },
          {
            id: "m2",
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Tokyo" } }],
            createdAt: 2,
          },
          {
            id: "m3",
            role: "tool",
            toolCallId: "call_1",
            name: "get_weather",
            content: JSON.stringify({ city: "Tokyo", tempC: 22, details: "sunny ".repeat(10) }),
            createdAt: 3,
          },
          { id: "m4", role: "user", content: "Thanks! And tomorrow?", createdAt: 4 },
        ],
      });

      const provider = makeMockProvider(async () => ({ role: "assistant", content: "ok" }));
      const built = await ctx.buildContext(session, provider);

      expect(built.messages.length).toBeGreaterThan(0);
      expect(built.messages[0].role).not.toBe("tool");
      const firstToolIdx = built.messages.findIndex((m) => m.role === "tool");
      if (firstToolIdx !== -1) {
        expect(firstToolIdx).toBeGreaterThan(0);
        expect(built.messages[firstToolIdx - 1].role).toBe("assistant");
        expect(built.messages[firstToolIdx - 1].toolCalls?.[0]?.id).toBe("call_1");
      }
    });

    it("keeps entire parallel tool-call batch together when pulling back", async () => {
      const ctx = new ContextManager({
        maxContextTokens: 105,
        autoCompact: false,
      });

      const session = makeSessionData("u1", "s1", {
        messages: [
          { id: "m1", role: "user", content: "Check Tokyo and Osaka", createdAt: 1 },
          {
            id: "m2",
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "c1", name: "weather", arguments: { city: "Tokyo" } },
              { id: "c2", name: "weather", arguments: { city: "Osaka" } },
            ],
            createdAt: 2,
          },
          { id: "m3", role: "tool", toolCallId: "c1", name: "weather", content: "Tokyo: 22C sunny", createdAt: 3 },
          { id: "m4", role: "tool", toolCallId: "c2", name: "weather", content: "Osaka: 24C cloudy ".repeat(8), createdAt: 4 },
          { id: "m5", role: "user", content: "Compare them", createdAt: 5 },
        ],
      });

      const provider = makeMockProvider(async () => ({ role: "assistant", content: "ok" }));
      const built = await ctx.buildContext(session, provider);

      expect(built.messages[0].role).toBe("assistant");
      expect(built.messages[0].toolCalls).toHaveLength(2);
      expect(built.messages.map((m) => m.role)).toEqual(["assistant", "tool", "tool", "user"]);
    });

    it("drops oversized parallel tool-call batch instead of exceeding token budget", async () => {
      const ctx = new ContextManager({
        maxContextTokens: 70,
        autoCompact: false,
      });

      const session = makeSessionData("u1", "s1", {
        messages: [
          { id: "m1", role: "user", content: "Check Tokyo and Osaka", createdAt: 1 },
          {
            id: "m2",
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "c1", name: "weather", arguments: { city: "Tokyo" } },
              { id: "c2", name: "weather", arguments: { city: "Osaka" } },
            ],
            createdAt: 2,
          },
          { id: "m3", role: "tool", toolCallId: "c1", name: "weather", content: "Tokyo: 22C sunny", createdAt: 3 },
          { id: "m4", role: "tool", toolCallId: "c2", name: "weather", content: "Osaka: 24C cloudy ".repeat(8), createdAt: 4 },
          { id: "m5", role: "user", content: "Compare them", createdAt: 5 },
        ],
      });

      const provider = makeMockProvider(async () => ({ role: "assistant", content: "ok" }));
      const built = await ctx.buildContext(session, provider);

      expect(built.messages.map((m) => m.role)).toEqual(["user"]);
      expect(built.messages[0].content).toBe("Compare them");
    });

    it("drops leading orphaned role: tool messages when history itself is corrupted", async () => {
      const ctx = new ContextManager({
        maxContextTokens: 1000,
        autoCompact: false,
      });

      const session = makeSessionData("u1", "s1", {
        messages: [
          { id: "m1", role: "tool", toolCallId: "ghost", name: "fn", content: "orphan result", createdAt: 1 },
          { id: "m2", role: "user", content: "Hello", createdAt: 2 },
        ],
      });

      const provider = makeMockProvider(async () => ({ role: "assistant", content: "ok" }));
      const built = await ctx.buildContext(session, provider);

      expect(built.messages).toEqual([{ role: "user", content: "Hello" }]);
    });
  });

  describe("Optimistic concurrency control (compareAndSwapSession & ConflictError)", () => {
    it("enforces atomic CAS on MemoryStorage", async () => {
      const storage = new MemoryStorage();
      await storage.compareAndSwapSession(makeSessionData("u1", "s1", { version: 1 }), 0);

      await expect(
        storage.compareAndSwapSession(makeSessionData("u1", "s1", { version: 1 }), 0)
      ).rejects.toThrow(ConflictError);

      await storage.compareAndSwapSession(makeSessionData("u1", "s1", { version: 2 }), 1);
      const loaded = await storage.loadSession("u1", "s1");
      expect(loaded?.version).toBe(2);
    });

    it("enforces atomic CAS on SQLiteStorage using json_extract($.version)", async () => {
      const storage = new SQLiteStorage({ dbPath: ":memory:" });
      try {
        await storage.compareAndSwapSession(makeSessionData("u1", "s1", { version: 1 }), 0);

        await expect(
          storage.compareAndSwapSession(makeSessionData("u1", "s1", { version: 2 }), 0)
        ).rejects.toMatchObject({
          name: "ConflictError",
          expectedVersion: 0,
          actualVersion: 1,
        });

        await storage.compareAndSwapSession(makeSessionData("u1", "s1", { version: 2 }), 1);
        const loaded = await storage.loadSession("u1", "s1");
        expect(loaded?.version).toBe(2);
      } finally {
        storage.close();
      }
    });

    it("invalidates L1 cache in CachedStorage when underlying CAS throws ConflictError", async () => {
      const base = new SQLiteStorage({ dbPath: ":memory:" });
      const cached = new CachedStorage(base);
      try {
        await cached.compareAndSwapSession(makeSessionData("u1", "s1", { version: 1 }), 0);
        // Simulate another process updating base directly to v2
        await base.compareAndSwapSession(
          makeSessionData("u1", "s1", {
            version: 2,
            messages: [{ id: "ext", role: "user", content: "from process 2", createdAt: 1 }],
          }),
          1
        );

        await expect(
          cached.compareAndSwapSession(makeSessionData("u1", "s1", { version: 2 }), 1)
        ).rejects.toThrow(ConflictError);

        // Next read must fetch fresh v2 instead of stale cached v1
        const reloaded = await cached.loadSession("u1", "s1");
        expect(reloaded?.version).toBe(2);
        expect(reloaded?.messages[0]?.content).toBe("from process 2");
      } finally {
        cached.close();
      }
    });

    it("supports atomic CAS in D1Storage, PostgresStorage, and RedisStorage (Lua eval & fallback)", async () => {
      // D1Storage conflict path (expectedVersion > 0 executes UPDATE, not INSERT)
      const d1Db = {
        prepare: (sql: string) => {
          const stmt = {
            bind: () => stmt,
            run: async () => ({ meta: { changes: sql.includes("UPDATE") ? 0 : 1 } }),
            first: async <T = Record<string, unknown>>() => ({ ver: 3 }) as T,
            all: async <T = Record<string, unknown>>() => ({ results: [] as T[] }),
          };
          return stmt;
        },
      };
      const d1 = new D1Storage(d1Db);
      await expect(
        d1.compareAndSwapSession(makeSessionData("u1", "s1", { version: 2 }), 1)
      ).rejects.toMatchObject({ name: "ConflictError", expectedVersion: 1, actualVersion: 3 });

      // PostgresStorage conflict path (expectedVersion > 0 executes UPDATE, not INSERT)
      const pgPool = {
        query: async <R = Record<string, unknown>>(sql: string) =>
          (sql.includes("UPDATE")
            ? { rows: [], rowCount: 0 }
            : { rows: [{ ver: "4" }], rowCount: 1 }) as { rows: R[]; rowCount: number },
      };
      const pg = new PostgresStorage(pgPool);
      await expect(
        pg.compareAndSwapSession(makeSessionData("u1", "s1", { version: 2 }), 1)
      ).rejects.toMatchObject({ name: "ConflictError", expectedVersion: 1, actualVersion: 4 });

      // RedisStorage Lua eval path (ioredis flavor)
      const evalMock = vi.fn().mockResolvedValueOnce([1, 0]).mockResolvedValueOnce([0, 5]);
      const redisEval = new RedisStorage(
        {
          get: async () => null,
          set: async () => "OK",
          del: async () => 1,
          eval: evalMock,
        },
        { ttlSeconds: 60 }
      );
      await redisEval.compareAndSwapSession(makeSessionData("u1", "s1", { version: 1 }), 0);
      expect(evalMock).toHaveBeenCalledTimes(1);
      await expect(
        redisEval.compareAndSwapSession(makeSessionData("u1", "s1", { version: 2 }), 1)
      ).rejects.toMatchObject({ name: "ConflictError", expectedVersion: 1, actualVersion: 5 });

      // RedisStorage fallback path (no eval)
      const store = new Map<string, string>();
      const redisFallback = new RedisStorage({
        get: async (k) => store.get(k) ?? null,
        set: async (k, v) => {
          store.set(k, v);
          return "OK";
        },
        del: async (k) => (store.delete(k) ? 1 : 0),
        sadd: async () => 1,
      });
      await redisFallback.compareAndSwapSession(makeSessionData("u1", "s1", { version: 1 }), 0);
      await expect(
        redisFallback.compareAndSwapSession(makeSessionData("u1", "s1", { version: 2 }), 0)
      ).rejects.toThrow(ConflictError);
    });
  });

  describe("Same-process dual Session instance safety & cross-process ConflictError recovery", () => {
    it("serializes concurrent chat() calls from two Session handles sharing the same storage without losing messages", async () => {
      const storage = new MemoryStorage();
      let callCount = 0;
      const provider = makeMockProvider(async (req) => {
        callCount++;
        const lastMsg = req.messages[req.messages.length - 1]?.content;
        await new Promise((r) => setTimeout(r, 20));
        return { role: "assistant", content: `reply-${callCount}:${lastMsg}` };
      });

      const ai = new AIClient({ provider, storage });
      const s1 = ai.session({ userId: "u1", sessionId: "shared-s" });
      const s2 = ai.session({ userId: "u1", sessionId: "shared-s" });

      await Promise.all([s1.chat("first"), s2.chat("second")]);

      const history = await s1.getHistory();
      expect(history).toHaveLength(4);
      expect(history.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
      const data = await storage.loadSession("u1", "shared-s");
      expect(data?.messages).toHaveLength(4);
      expect(data?.version).toBe(3); // init v1 + first v2 + second v3
    });

    it("throws ConflictError on external concurrent write and clears stale cache so retry succeeds", async () => {
      const storage = new SQLiteStorage({ dbPath: ":memory:" });
      try {
        let turn = 0;
        const provider = makeMockProvider(async (req) => {
          turn++;
          if (turn === 2) {
            // Simulate another process updating the DB mid-flight
            await storage.saveSession(
              makeSessionData("u1", "s-conflict", {
                version: 99,
                messages: [
                  { id: "m1", role: "user", content: "hi", createdAt: 1 },
                  { id: "m2", role: "assistant", content: "hello", createdAt: 2 },
                  { id: "m3", role: "user", content: "from other pod", createdAt: 3 },
                ],
              })
            );
          }
          return { role: "assistant", content: `resp-${turn}:${req.messages.length}` };
        });

        const session = new Session({
          userId: "u1",
          sessionId: "s-conflict",
          storage,
          provider,
        });

        await session.chat("hi");
        await expect(session.chat("stale turn")).rejects.toThrow(ConflictError);

        // Next call reloads fresh v99 from DB and succeeds as v100
        await session.chat("retry turn");
        const history = await session.getHistory();
        expect(history.some((m) => m.content === "from other pod")).toBe(true);
        expect(history.some((m) => m.content === "retry turn")).toBe(true);
      } finally {
        storage.close();
      }
    });
  });

  describe("Session.chat() tool-execution side-effect safety", () => {
    it("persists completed round-1 tool messages when round-2 LLM call fails by default", async () => {
      const storage = new MemoryStorage();
      let round = 0;
      const provider = makeMockProvider(async () => {
        round++;
        if (round === 1) {
          return {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "tc_1", name: "create_order", arguments: { sku: "ABC" } }],
          };
        }
        throw new ProviderError("Upstream 500", { statusCode: 500, protocol: "openai" });
      });

      const execute = vi.fn(async () => ({ orderId: "ORD-123" }));
      const session = new Session({
        userId: "u1",
        sessionId: "order-s",
        storage,
        provider,
        tools: [{ name: "create_order", execute }],
      });

      await expect(session.chat("Buy ABC")).rejects.toThrow("Upstream 500");
      expect(execute).toHaveBeenCalledTimes(1);

      const persisted = await storage.loadSession("u1", "order-s");
      expect(persisted?.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
      expect(persisted?.messages[2]?.content).toContain("ORD-123");
    });

    it("rolls back tool messages when persistToolsOnError is false", async () => {
      const storage = new MemoryStorage();
      let round = 0;
      const provider = makeMockProvider(async () => {
        round++;
        if (round === 1) {
          return {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "tc_1", name: "lookup", arguments: {} }],
          };
        }
        throw new ProviderError("Upstream 500", { statusCode: 500, protocol: "openai" });
      });

      const session = new Session({
        userId: "u1",
        sessionId: "lookup-s",
        storage,
        provider,
        persistToolsOnError: false,
        tools: [{ name: "lookup", execute: async () => ({ ok: true }) }],
      });

      await expect(session.chat("Search")).rejects.toThrow("Upstream 500");
      const history = await session.getHistory();
      expect(history).toEqual([]);
    });
  });

  describe("RedisStorage chunked MGET scaling", () => {
    it("batches mget calls in chunks of 500 when listing > 1,000 sessions", async () => {
      const ids = Array.from({ length: 1205 }, (_, i) => `s_${i}`);
      const mgetCalls: number[] = [];
      const redis = new RedisStorage({
        get: async () => null,
        set: async () => "OK",
        del: async () => 1,
        smembers: async () => ids,
        mget: async (...keys: string[]) => {
          mgetCalls.push(keys.length);
          return keys.map((k, idx) =>
            JSON.stringify(makeSessionData("u1", k.split(":").pop()!, { updatedAt: idx }))
          );
        },
      });

      const list = await redis.listSessions("u1", { limit: 10 });
      expect(mgetCalls).toEqual([500, 500, 205]);
      expect(list).toHaveLength(10);
    });
  });

  describe("Compaction control forwarding & deleteSession version cleanup", () => {
    it("forwards sessionId, userId, and reasoning: false during auto-compaction", async () => {
      const captured: ProviderChatRequest[] = [];
      const ctx = new ContextManager({
        maxContextTokens: 80,
        compactThresholdTokens: 20,
        keepRecentMessages: 2,
      });
      const provider = makeMockProvider(async (req) => {
        captured.push(req);
        return { role: "assistant", content: "compact summary" };
      });

      const session = makeSessionData("u_compact", "s_compact", {
        messages: [
          { id: "1", role: "user", content: "a ".repeat(20), createdAt: 1 },
          { id: "2", role: "assistant", content: "b ".repeat(20), createdAt: 2 },
          { id: "3", role: "user", content: "c", createdAt: 3 },
          { id: "4", role: "assistant", content: "d", createdAt: 4 },
        ],
      });

      const built = await ctx.buildContext(session, provider);
      expect(built.compacted).toBe(true);
      expect(captured[0]?.sessionId).toBe("s_compact");
      expect(captured[0]?.userId).toBe("u_compact");
      expect(captured[0]?.reasoning).toBe(false);
    });

    it("clears process-local version cache when AIClient.deleteSession() runs", async () => {
      const storage = new MemoryStorage();
      const provider = makeMockProvider(async () => ({ role: "assistant", content: "ok" }));
      const ai = new AIClient({ provider, storage });

      const s = ai.session({ userId: "u1", sessionId: "del-s" });
      await s.chat("hello");
      expect((await storage.loadSession("u1", "del-s"))?.version).toBe(2);

      await ai.deleteSession("u1", "del-s");
      // A fresh handle should cleanly re-create at version 1/2 without hitting stale cached version
      const s2 = ai.session({ userId: "u1", sessionId: "del-s" });
      await s2.chat("reborn");
      const recreated = await storage.loadSession("u1", "del-s");
      expect(recreated?.messages).toHaveLength(2);
      expect(recreated?.version).toBe(2);
    });
  });
});
