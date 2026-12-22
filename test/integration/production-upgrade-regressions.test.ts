import { describe, it, expect, vi } from "vitest";
import {
  AIClient,
  AnthropicProvider,
  CachedProvider,
  CachedStorage,
  ContextManager,
  GeminiProvider,
  LoadBalancedProvider,
  MemoryStorage,
  MemoryStreamFilter,
  OpenAICompatibleProvider,
  ResponseCache,
  SQLiteStorage,
  SQLiteMemoryStorage,
  SessionNotFoundError,
  executeProviderFetch,
  fetchWithRetry,
  type IProvider,
  type SessionData,
} from "../../src/index.js";

describe("Production Upgrade Regressions", () => {
  describe("ContextManager incremental compaction", () => {
    it("does not re-compact immediately on next turn and only summarizes newly aged messages", async () => {
      const summarizedInputs: string[] = [];
      const mockProvider: IProvider = {
        protocol: "mock",
        chat: async (req) => {
          const content = String(req.messages[0]?.content ?? "");
          summarizedInputs.push(content);
          return { role: "assistant", content: `Summary #${summarizedInputs.length}` };
        },
        chatStream: async function* () {},
      };

      const manager = new ContextManager({
        maxContextTokens: 200,
        compactThresholdTokens: 60,
        keepRecentMessages: 2,
        autoCompact: true,
      });

      const session: SessionData = {
        userId: "u1",
        sessionId: "s-inc",
        systemContext: "Sys",
        messages: [
          { id: "m1", role: "user", content: "UniqueAlphaOne ".repeat(8), createdAt: 1 },
          { id: "m2", role: "assistant", content: "UniqueBetaTwo ".repeat(8), createdAt: 2 },
          { id: "m3", role: "user", content: "RecentThree", createdAt: 3 },
          { id: "m4", role: "assistant", content: "RecentFour", createdAt: 4 },
        ],
        createdAt: 1,
        updatedAt: 1,
      };

      // First compaction summarizes m1 and m2 only
      const c1 = await manager.buildContext(session, mockProvider);
      expect(c1.compacted).toBe(true);
      expect(summarizedInputs).toHaveLength(1);
      expect(summarizedInputs[0]).toContain("UniqueAlphaOne");
      expect(summarizedInputs[0]).toContain("UniqueBetaTwo");
      expect(session.compactedMessageCount).toBe(2);
      expect(session.lastCompactedMessageId).toBe("m2");

      // Next single turn keeps uncompacted count <= keepRecentMessages -> must NOT re-compact
      session.messages.push({ id: "m5", role: "user", content: "TinyFive", createdAt: 5 });
      // Wait: 3 uncompacted messages > keepRecentMessages (2), but total active tokens < 60
      const c2 = await manager.buildContext(session, mockProvider);
      expect(c2.compacted).toBe(false);
      expect(summarizedInputs).toHaveLength(1);
      expect(c2.messages.map((m) => m.content)).toEqual(["RecentThree", "RecentFour", "TinyFive"]);

      // Push enough new messages to trigger a 2nd compaction
      session.messages.push(
        { id: "m6", role: "assistant", content: "NewDeltaSix ".repeat(10), createdAt: 6 },
        { id: "m7", role: "user", content: "NewEpsilonSeven ".repeat(10), createdAt: 7 },
        { id: "m8", role: "assistant", content: "FinalEight", createdAt: 8 }
      );

      const c3 = await manager.buildContext(session, mockProvider);
      expect(c3.compacted).toBe(true);
      expect(summarizedInputs).toHaveLength(2);
      // Must NOT re-send m1/m2 raw text in the 2nd compaction payload
      expect(summarizedInputs[1]).not.toContain("UniqueAlphaOne");
      expect(summarizedInputs[1]).not.toContain("UniqueBetaTwo");
      expect(summarizedInputs[1]).toContain("RecentThree");
      expect(summarizedInputs[1]).toContain("NewDeltaSix");
      expect(session.lastCompactedMessageId).toBe("m6");
    });
  });

  describe("Session safety: path heuristic and early stream break", () => {
    it("does not treat plain-text system prompt matching a CWD folder name (e.g. 'src' or 'docs') as a knowledge base path", async () => {
      let seenSystem: string | undefined;
      const client = new AIClient({
        provider: {
          protocol: "mock",
          chat: async (req) => {
            seenSystem = req.system;
            return { role: "assistant", content: "ok" };
          },
          chatStream: async function* () {},
        },
        storage: new MemoryStorage(),
      });

      const session = client.session({ userId: "u1", sessionId: "s-plain", system: "docs" });
      expect(session.getKnowledgeManager()).toBeUndefined();
      await session.chat("hello");
      expect(seenSystem).toBe("docs");
    });

    it("rolls back or persists partial turn cleanly when consumer breaks out of chatStream() early", async () => {
      const storage = new MemoryStorage();
      const provider: IProvider = {
        protocol: "mock",
        chat: async () => ({ role: "assistant", content: "ok" }),
        chatStream: async function* () {
          yield { delta: "part1 ", done: false };
          yield { delta: "part2 ", done: false };
          yield { delta: "part3", done: true };
        },
      };

      const client = new AIClient({ provider, storage });
      const s = client.session({ userId: "u1", sessionId: "s-break" });

      // Break after first chunk -> partial assistant message persisted with interrupted/cancelled metadata
      for await (const chunk of await s.chatStream("hello stream")) {
        expect(chunk.delta).toBe("part1 ");
        break;
      }

      const history = await s.getHistory();
      expect(history).toHaveLength(2);
      expect(history[1].content).toBe("part1 ");
      expect(history[1].metadata?.cancelled).toBe(true);

      // Verify persisted storage matches in-memory state
      const loaded = await storage.loadSession("u1", "s-break");
      expect(loaded?.messages).toHaveLength(2);
      expect(loaded?.messages[1].content).toBe("part1 ");
    });

    it("rolls back dangling user message if consumer breaks before any text delta is emitted", async () => {
      const storage = new MemoryStorage();
      const provider: IProvider = {
        protocol: "mock",
        chat: async () => ({ role: "assistant", content: "ok" }),
        chatStream: async function* () {
          yield { delta: "", reasoning: "thinking...", done: false };
          yield { delta: "answer", done: true };
        },
      };

      const client = new AIClient({ provider, storage });
      const s = client.session({ userId: "u1", sessionId: "s-break-empty" });

      for await (const _ of await s.chatStream("hi")) {
        break;
      }

      expect(await s.getHistory()).toHaveLength(0);
    });
  });

  describe("CachedStorage write-through safety & contract consistency", () => {
    it("does not pollute L1 cache when underlying saveSession or updateSession fails", async () => {
      const base = new MemoryStorage();
      const cached = new CachedStorage(base);

      const session: SessionData = {
        userId: "u1",
        sessionId: "s-fail",
        messages: [],
        createdAt: 1,
        updatedAt: 1,
      };

      // updateSession on non-existent session must throw AND leave cache empty
      await expect(cached.updateSession(session)).rejects.toBeInstanceOf(SessionNotFoundError);
      expect(cached.cachedCount).toBe(0);
      expect(await cached.loadSession("u1", "s-fail")).toBeNull();

      // saveSession failure must not populate L1 cache
      vi.spyOn(base, "saveSession").mockRejectedValueOnce(new Error("disk full"));
      await expect(cached.saveSession(session)).rejects.toThrow("disk full");
      expect(cached.cachedCount).toBe(0);

      // Empty userId/sessionId returns null/false consistently with MemoryStorage & SQLiteStorage
      expect(await cached.loadSession("", "s")).toBeNull();
      expect(await cached.deleteSession("u", "")).toBe(false);
    });
  });

  describe("SQLite independent schema migration tracking & punctuation queries", () => {
    it("tracks session_storage and persistent_memory schema versions independently", () => {
      const storage = new SQLiteStorage({ dbPath: ":memory:" });
      const memStorage = new SQLiteMemoryStorage({
        db: storage.getRawDatabase(),
        ownsConnection: false,
      });

      const rows = storage
        .getRawDatabase()
        .prepare("SELECT component, version FROM ai_schema_migrations ORDER BY component")
        .all() as Array<{ component: string; version: number }>;

      expect(rows).toEqual([
        { component: "persistent_memory", version: 2 },
        { component: "session_storage", version: 2 },
      ]);

      // Punctuation-only query does not dump all chunks unless fallbackOnNoMatch is true
      storage.saveChunks("a.md", [{ heading: "H", content: "secret chunk", tokens: 5 }]);
      expect(storage.searchChunks("'''***")).toEqual([]);
      expect(storage.searchChunks("'''***", 5, undefined, { fallbackOnNoMatch: true })).toHaveLength(1);

      memStorage.close();
      storage.close();
    });
  });

  describe("Provider retry body cancel, timeouts, and protocol fixes", () => {
    it("cancels response body on transient retry and throws TimeoutError when request hangs", async () => {
      const cancelSpy = vi.fn().mockResolvedValue(undefined);
      let calls = 0;
      const mockFetch: typeof fetch = async () => {
        calls++;
        if (calls === 1) {
          const res = new Response("rate limited", { status: 429 });
          Object.defineProperty(res, "body", { value: { cancel: cancelSpy } });
          return res;
        }
        return new Response("ok", { status: 200 });
      };

      const res = await fetchWithRetry(mockFetch, "https://example.com", {}, 1, 10, 5000);
      expect(res.status).toBe(200);
      expect(cancelSpy).toHaveBeenCalledTimes(1);

      // Timeout test
      const hangingFetch: typeof fetch = async (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });

      await expect(
        executeProviderFetch(hangingFetch, "openai", "https://example.com", {}, 0, 10, 30)
      ).rejects.toThrow(/timed out/i);
    });

    it("Anthropic joins multiple content/thinking blocks, omits non-1 temperature during thinking, includes cache tokens in stream, and emits done at EOF", async () => {
      let sentBody: any;
      const anth = new AnthropicProvider({
        protocol: "anthropic",
        baseUrl: "https://api.anthropic.com",
        apiKey: "k",
        model: "claude",
        fetch: async (_url, init) => {
          sentBody = JSON.parse(String(init?.body));
          if (sentBody.stream) {
            const sse =
              'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":2}}}\n\n' +
              'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n' +
              'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":7}}\n\n';
            return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
          }
          return new Response(
            JSON.stringify({
              content: [
                { type: "thinking", thinking: "Step 1. " },
                { type: "thinking", thinking: "Step 2." },
                { type: "text", text: "Hello " },
                { type: "text", text: "World!" },
              ],
            }),
            { status: 200 }
          );
        },
      });

      const res = await anth.chat({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image_url", image_url: { url: "https://example.com/img.png" } },
            ],
          },
        ],
        temperature: 0.2,
        reasoning: { enabled: true, budgetTokens: 1024 },
      });

      expect(sentBody.temperature).toBeUndefined();
      expect(sentBody.messages[0].content[1]).toEqual({
        type: "image",
        source: { type: "url", url: "https://example.com/img.png" },
      });
      expect(res.reasoning).toBe("Step 1. Step 2.");
      expect(res.content).toBe("Hello World!");

      const chunks = [];
      for await (const c of await anth.chatStream({ messages: [{ role: "user", content: "hi" }] })) {
        chunks.push(c);
      }
      const last = chunks[chunks.length - 1];
      expect(last.done).toBe(true);
      expect(last.usage).toEqual({ promptTokens: 17, completionTokens: 7, totalTokens: 24 });
    });

    it("Gemini emits final done chunk when stream closes without finishReason", async () => {
      const gemini = new GeminiProvider({
        protocol: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com",
        apiKey: "k",
        model: "gemini-2.0-flash",
        fetch: async () => {
          const sse =
            'data: {"candidates":[{"content":{"parts":[{"text":"part"}]}}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"totalTokenCount":7}}\n\n';
          return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
        },
      });

      const chunks = [];
      for await (const c of await gemini.chatStream({ messages: [{ role: "user", content: "hi" }] })) {
        chunks.push(c);
      }
      expect(chunks[chunks.length - 1].done).toBe(true);
      expect(chunks[chunks.length - 1].usage).toEqual({
        promptTokens: 5,
        completionTokens: 2,
        totalTokens: 7,
      });
    });

    it("OpenAICompatibleProvider allows opting out of stream_options", async () => {
      let sentBody: any;
      const oai = new OpenAICompatibleProvider({
        protocol: "openai",
        baseUrl: "https://api.example.com/v1",
        apiKey: "k",
        model: "m",
        fetch: async (_url, init) => {
          sentBody = JSON.parse(String(init?.body));
          return new Response('data: [DONE]\n\n', {
            headers: { "Content-Type": "text/event-stream" },
          });
        },
      });

      for await (const _ of await oai.chatStream({
        messages: [{ role: "user", content: "hi" }],
        customOptions: { stream_options: false },
      })) {
        // consume
      }
      expect(sentBody.stream_options).toBeUndefined();
    });
  });

  describe("LoadBalancedProvider hardening", () => {
    it("remaps pinned sessions across updateTargets reorder and fails over on 401 when distinct API keys exist", async () => {
      const seenAuth: string[] = [];
      const lb = new LoadBalancedProvider({
        protocol: "openai",
        model: "m",
        targets: [
          { baseUrl: "https://node-a.test/v1", apiKey: "bad-key" },
          { baseUrl: "https://node-b.test/v1", apiKey: "good-key" },
        ],
        sessionAffinity: true,
        fetch: async (_url, init) => {
          const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
          seenAuth.push(auth);
          if (auth.includes("bad-key")) {
            return new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 });
          }
          return new Response(
            JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }),
            { status: 200 }
          );
        },
      });

      const res = await lb.chat({
        sessionId: "sess-auth",
        messages: [{ role: "user", content: "hello" }],
      });
      expect(res.content).toBe("ok");
      expect(seenAuth).toEqual(["Bearer bad-key", "Bearer good-key"]);
      expect(lb.getPinnedTarget("sess-auth")?.baseUrl).toBe("https://node-b.test/v1");

      // Reorder targets: node-b moves from index 1 to index 0
      lb.updateTargets([
        { baseUrl: "https://node-b.test/v1", apiKey: "good-key" },
        { baseUrl: "https://node-a.test/v1", apiKey: "bad-key" },
      ]);
      expect(lb.getPinnedTargetIndex("sess-auth")).toBe(0);
      expect(lb.getPinnedTarget("sess-auth")?.baseUrl).toBe("https://node-b.test/v1");
    });

    it("passes reasoning default through LoadBalancedProvider rebuildProviders", async () => {
      let seenBody: any;
      const lb = new LoadBalancedProvider({
        protocol: "openai",
        model: "m",
        baseUrls: ["https://node-a.test/v1"],
        apiKey: "k",
        reasoning: false,
        fetch: async (_url, init) => {
          seenBody = JSON.parse(String(init?.body));
          return new Response(
            JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }),
            { status: 200 }
          );
        },
      });

      await lb.chat({ messages: [{ role: "user", content: "hi" }] });
      expect(seenBody.reasoning_effort).toBe("none");
    });
  });

  describe("ResponseCache and MemoryStreamFilter hardening", () => {
    it("generates stable cache keys including customOptions and caches streaming reasoning", async () => {
      const cache = new ResponseCache();
      const k1 = cache.generateKey({
        messages: [{ role: "user", content: "hi" }],
        customOptions: { b: 2, a: 1, timeoutMs: 5000 },
      });
      const k2 = cache.generateKey({
        messages: [{ role: "user", content: "hi" }],
        customOptions: { a: 1, b: 2, maxRetries: 0 },
      });
      const k3 = cache.generateKey({
        messages: [{ role: "user", content: "hi" }],
        customOptions: { a: 1, b: 3 },
      });
      expect(k1).toBe(k2);
      expect(k1).not.toBe(k3);

      let calls = 0;
      const cached = new CachedProvider(
        {
          protocol: "mock",
          chat: async () => ({ role: "assistant", content: "x" }),
          chatStream: async function* () {
            calls++;
            yield { delta: "", reasoning: "thought", done: false };
            yield { delta: "final", done: true };
          },
        },
        cache
      );

      let r1 = "";
      let t1 = "";
      for await (const c of await cached.chatStream({ messages: [{ role: "user", content: "q" }] })) {
        if (c.reasoning) r1 += c.reasoning;
        t1 += c.delta;
      }
      expect(r1).toBe("thought");
      expect(t1).toBe("final");

      let r2 = "";
      let t2 = "";
      for await (const c of await cached.chatStream({ messages: [{ role: "user", content: "q" }] })) {
        if (c.reasoning) r2 += c.reasoning;
        t2 += c.delta;
      }
      expect(calls).toBe(1);
      expect(r2).toBe("thought");
      expect(t2).toBe("final");
    });

    it("handles overlapping false prefixes in MemoryStreamFilter without losing bytes", () => {
      const filter = new MemoryStreamFilter();
      const input = '<<<<<<AI_MEMORY>>>{"skip":true}<<<END_AI_MEMORY>>> done!';
      let out = "";
      for (const ch of input) {
        out += filter.push(ch);
      }
      const { flushed, result } = filter.finish();
      out += flushed;
      expect(out).toBe("<<<done!");
      expect(result.hadMemoryBlock).toBe(true);
      expect(result.capturedJson).toBe('{"skip":true}');
    });
  });
});
