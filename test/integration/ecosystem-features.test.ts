import { describe, it, expect } from "vitest";
import {
  AIClient,
  AnthropicProvider,
  GeminiProvider,
  InvalidRequestError,
  LoadBalancedProvider,
  MemoryStorage,
  OpenAICompatibleProvider,
  ResponseCache,
  SQLiteStorage,
  estimateMessageTokens,
  type IProvider,
} from "../../src/index.js";
import * as CoreExports from "../../src/core.js";

describe("Ecosystem Upgrade Features", () => {
  describe("Cross-provider Tool Calling wire protocol", () => {
    it("translates tools, tool_calls, and tool messages for OpenAI", async () => {
      const payloads: any[] = [];
      const oai = new OpenAICompatibleProvider({
        protocol: "openai",
        baseUrl: "https://api.example.com/v1",
        apiKey: "k",
        model: "gpt-4o",
        fetch: async (_u, init) => {
          payloads.push(JSON.parse(String(init?.body)));
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_1",
                        type: "function",
                        function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        },
      });

      const res = await oai.chat({
        messages: [
          { role: "user", content: "Weather?" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "c0", name: "ping", arguments: { ok: true } }],
          },
          { role: "tool", toolCallId: "c0", name: "ping", content: '{"pong":true}' },
        ],
        tools: [{ name: "get_weather", description: "Fetch weather", parameters: { type: "object" } }],
        toolChoice: { name: "get_weather" },
      });

      expect(payloads[0].tools[0].function.name).toBe("get_weather");
      expect(payloads[0].tool_choice).toEqual({ type: "function", function: { name: "get_weather" } });
      expect(payloads[0].messages[1].tool_calls[0].id).toBe("c0");
      expect(payloads[0].messages[2]).toEqual({
        role: "tool",
        tool_call_id: "c0",
        content: '{"pong":true}',
      });
      expect(res.stopReason).toBe("tool_calls");
      expect(res.toolCalls).toEqual([
        {
          id: "call_1",
          name: "get_weather",
          arguments: { city: "Tokyo" },
          rawArguments: '{"city":"Tokyo"}',
        },
      ]);
    });

    it("translates tools, tool_use, and tool_result for Anthropic", async () => {
      let sentBody: any;
      const anth = new AnthropicProvider({
        protocol: "anthropic",
        baseUrl: "https://api.anthropic.com",
        apiKey: "k",
        model: "claude",
        fetch: async (_u, init) => {
          sentBody = JSON.parse(String(init?.body));
          return new Response(
            JSON.stringify({
              stop_reason: "tool_use",
              content: [{ type: "tool_use", id: "tu_1", name: "sum", input: { a: 2, b: 3 } }],
            }),
            { status: 200 }
          );
        },
      });

      const res = await anth.chat({
        messages: [
          { role: "user", content: "Add 2+3" },
          { role: "assistant", content: "Calling", toolCalls: [{ id: "tu_0", name: "init", arguments: {} }] },
          { role: "tool", toolCallId: "tu_0", name: "init", content: "ready" },
        ],
        tools: [{ name: "sum", description: "Sum numbers" }],
        toolChoice: "required",
      });

      expect(sentBody.tools[0].input_schema).toEqual({ type: "object", properties: {} });
      expect(sentBody.tool_choice).toEqual({ type: "any" });
      expect(sentBody.messages[1].content).toEqual([
        { type: "text", text: "Calling" },
        { type: "tool_use", id: "tu_0", name: "init", input: {} },
      ]);
      expect(sentBody.messages[2].content[0]).toEqual({
        type: "tool_result",
        tool_use_id: "tu_0",
        content: "ready",
      });
      expect(res.toolCalls).toEqual([{ id: "tu_1", name: "sum", arguments: { a: 2, b: 3 } }]);
    });

    it("translates functionDeclarations, functionCall, and functionResponse for Gemini", async () => {
      let sentBody: any;
      const gemini = new GeminiProvider({
        protocol: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com",
        apiKey: "k",
        model: "gemini-2.0-flash",
        fetch: async (_u, init) => {
          sentBody = JSON.parse(String(init?.body));
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  finishReason: "STOP",
                  content: {
                    parts: [{ functionCall: { name: "lookup", args: { id: "42" } } }],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        },
      });

      const res = await gemini.chat({
        messages: [
          { role: "user", content: "find 42" },
          { role: "assistant", content: "", toolCalls: [{ id: "g0", name: "auth", arguments: {} }] },
          { role: "tool", toolCallId: "g0", name: "auth", content: '{"ok":true}' },
        ],
        tools: [{ name: "lookup", description: "Lookup record" }],
        toolChoice: { name: "lookup" },
      });

      expect(sentBody.tools[0].functionDeclarations[0].name).toBe("lookup");
      expect(sentBody.toolConfig.functionCallingConfig).toEqual({
        mode: "ANY",
        allowedFunctionNames: ["lookup"],
      });
      expect(sentBody.contents[2].parts[0]).toEqual({
        functionResponse: { name: "auth", response: { ok: true } },
      });
      expect(res.toolCalls?.[0].name).toBe("lookup");
      expect(res.toolCalls?.[0].arguments).toEqual({ id: "42" });
    });
  });

  describe("Session automatic tool loop & token accounting", () => {
    it("executes multi-round tool calls, handles tool errors gracefully, and records onToolCall hooks", async () => {
      const toolEvents: Array<{ toolName: string; ok: boolean; round: number }> = [];
      let turn = 0;

      const mockProvider: IProvider = {
        protocol: "mock",
        chat: async (req) => {
          turn++;
          if (turn === 1) {
            return {
              role: "assistant",
              content: "",
              toolCalls: [
                { id: "c1", name: "multiply", arguments: { a: 6, b: 7 } },
                { id: "c2", name: "flaky", arguments: {} },
              ],
            };
          }
          const toolMsgs = req.messages.filter((m) => m.role === "tool");
          expect(toolMsgs).toHaveLength(2);
          expect(toolMsgs[0].content).toBe('{"product":42}');
          expect(toolMsgs[1].content).toContain("boom");
          return { role: "assistant", content: "The product is 42 (flaky failed)." };
        },
        chatStream: async () => (async function* () {})(),
      };

      const client = new AIClient({
        provider: mockProvider,
        storage: new MemoryStorage(),
        hooks: {
          onToolCall: (e) => {
            toolEvents.push({ toolName: e.toolName, ok: e.ok, round: e.round });
            throw new Error("hook errors must be swallowed");
          },
        },
      });

      const session = client.session({
        userId: "u1",
        sessionId: "s-tools",
        tools: [
          {
            name: "multiply",
            parameters: { type: "object" },
            execute: async ({ a, b }) => ({ product: Number(a) * Number(b) }),
          },
          {
            name: "flaky",
            execute: async () => {
              throw new Error("boom");
            },
          },
        ],
      });

      const reply = await session.chat("Multiply 6 and 7");
      expect(reply.content).toBe("The product is 42 (flaky failed).");
      expect(reply.toolRounds).toBe(1);
      expect(toolEvents).toEqual([
        { toolName: "multiply", ok: true, round: 1 },
        { toolName: "flaky", ok: false, round: 1 },
      ]);

      const history = await session.getHistory();
      expect(history.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "assistant"]);

      // Token estimator accounts for toolCalls
      const baseTokens = estimateMessageTokens({ role: "assistant", content: "" });
      const toolTokens = estimateMessageTokens(history[1]);
      expect(toolTokens).toBeGreaterThan(baseTokens);
    });

    it("preserves tool metadata across follow-up turns, markdown export, fork, loadSession, chatStream, and unwinds cleanly on rollback", async () => {
      const capturedRequests: any[] = [];
      let callIdx = 0;

      const provider: IProvider = {
        protocol: "openai",
        chat: async (req) => {
          capturedRequests.push(req);
          callIdx++;
          if (callIdx === 1) {
            return {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "call_99", name: "ping", arguments: { n: 1 } }],
            };
          }
          if (callIdx === 2) {
            return { role: "assistant", content: "pong 1" };
          }
          return { role: "assistant", content: "follow-up ok" };
        },
        chatStream: async (req) => (async function* () {
          capturedRequests.push(req);
          yield { delta: "streamed", done: true };
        })(),
      };

      const storage = new MemoryStorage();
      const pingTool = {
        name: "ping",
        parameters: { type: "object" },
        execute: async ({ n }: Record<string, unknown>) => ({ pong: n }),
      };

      const client = new AIClient({ provider, storage });
      const s1 = client.session({
        userId: "u1",
        sessionId: "s-multi-tool",
        tools: [pingTool],
      });

      // Turn 1: executes tool call
      await s1.chat("Run ping");
      // Turn 2: follow-up must still carry toolCalls / toolCallId / name into provider request
      await s1.chat("What happened?");
      const followUpReq = capturedRequests[2];
      expect(followUpReq.messages[1].toolCalls?.[0].id).toBe("call_99");
      expect(followUpReq.messages[2].role).toBe("tool");
      expect(followUpReq.messages[2].toolCallId).toBe("call_99");
      expect(followUpReq.messages[2].name).toBe("ping");

      // Markdown export renders tool role accurately
      const md = await s1.export("markdown");
      expect(md).toContain("🔧 Tool (ping)");
      expect(md).not.toContain("### ⚙️ System");

      // chatStream forwards tools & toolChoice
      for await (const _ of await s1.chatStream("stream test", { toolChoice: "auto" })) {
        // drain
      }
      expect(capturedRequests[3].tools?.[0].name).toBe("ping");
      expect(capturedRequests[3].toolChoice).toBe("auto");

      // Fork preserves tools & supports rollback of entire tool-calling turn
      const forked = await s1.fork("s-forked", 4);
      const rolled = await forked.rollback();
      expect(rolled?.userMessage?.content).toBe("Run ping");
      expect(rolled?.assistantMessage?.content).toBe("pong 1");
      expect(await forked.getMessageCount()).toBe(0);

      // loadSession accepts tools / hooks / logger
      const loaded = await client.loadSession("u1", "s-multi-tool", { tools: [pingTool] });
      expect(loaded).not.toBeNull();
    });
  });

  describe("Session.chatJson structured output", () => {
    it("recovers from malformed JSON with corrective retry, validates output, and keeps history clean", async () => {
      let attempt = 0;
      const client = new AIClient({
        provider: {
          protocol: "openai",
          chat: async () => {
            attempt++;
            if (attempt === 1) {
              return { role: "assistant", content: "not valid json" };
            }
            return { role: "assistant", content: '```json\n{"name":"Alice","score":95}\n```' };
          },
          chatStream: async () => (async function* () {})(),
        },
        storage: new MemoryStorage(),
      });

      const session = client.session({ userId: "u1", sessionId: "s-json" });
      const res = await session.chatJson("Extract user", {
        schema: { type: "object", properties: { name: { type: "string" }, score: { type: "number" } } },
        validate: (d) => {
          const obj = d as { name: string; score: number };
          if (typeof obj.name !== "string" || typeof obj.score !== "number") {
            throw new Error("invalid shape");
          }
          return obj;
        },
        maxParseRetries: 1,
      });

      expect(attempt).toBe(2);
      expect(res.data).toEqual({ name: "Alice", score: 95 });
      const history = await session.getHistory();
      expect(history).toHaveLength(2);
      expect(history[0].content).toBe("Extract user");
      expect(history[1].content).toBe('```json\n{"name":"Alice","score":95}\n```');
    });

    it("throws InvalidRequestError and rolls back history when JSON validation keeps failing", async () => {
      const client = new AIClient({
        provider: {
          protocol: "mock",
          chat: async () => ({ role: "assistant", content: "still broken" }),
          chatStream: async () => (async function* () {})(),
        },
        storage: new MemoryStorage(),
      });

      const session = client.session({ userId: "u1", sessionId: "s-json-fail" });
      await expect(session.chatJson("Extract", { maxParseRetries: 1 })).rejects.toBeInstanceOf(
        InvalidRequestError
      );
      expect(await session.getMessageCount()).toBe(0);
    });
  });

  describe("Observability, CacheStats, Health, and Core subpath", () => {
    it("reports ResponseCache stats, LoadBalancer health, AIClient health, and lifecycle hooks", async () => {
      const events: string[] = [];
      const cache = new ResponseCache({ maxEntries: 2 });

      const lb = new LoadBalancedProvider({
        protocol: "openai",
        model: "m",
        targets: [
          { baseUrl: "https://fail.test/v1", apiKey: "k1" },
          { baseUrl: "https://ok.test/v1", apiKey: "k2" },
        ],
        hooks: {
          onFailover: () => events.push("failover"),
        },
        fetch: async (url) => {
          if (String(url).includes("fail.test")) {
            return new Response("busy", { status: 429 });
          }
          return new Response(
            JSON.stringify({ choices: [{ message: { role: "assistant", content: "hello" } }] }),
            { status: 200 }
          );
        },
      });

      const client = new AIClient({
        provider: lb,
        storage: new SQLiteStorage({ dbPath: ":memory:" }),
        cache,
        hooks: {
          onRequestStart: () => events.push("start"),
          onRequestEnd: () => events.push("end"),
          onCacheHit: () => events.push("cache_hit"),
        },
      });

      const session = client.session({ userId: "u1", sessionId: "s-health" });
      await session.chat("ping");
      // Identical raw call hits cache
      const cachedRes = await client.getProvider().chat({
        messages: [{ role: "user", content: "ping" }],
      });
      expect(cachedRes.content).toBe("hello");

      expect(events).toContain("start");
      expect(events).toContain("end");
      expect(events).toContain("failover");
      expect(events).toContain("cache_hit");

      const health = await client.getHealth();
      expect(health.ok).toBe(true);
      expect(health.provider.loadBalancer?.healthyTargets).toBe(1);
      expect(health.provider.loadBalancer?.coolingDownTargets).toBe(1);
      expect(health.cache?.hits).toBe(1);
      expect(health.cache?.misses).toBeGreaterThanOrEqual(1);
      expect(health.cache?.hitRate).toBeGreaterThan(0);
      expect(health.storage.type).toBe("sqlite");
      expect(health.knowledge?.enabled).toBe(false);

      client.close();
    });

    it("exports core runtime-agnostic modules from ai-session/core", () => {
      expect(CoreExports.VERSION).toBe("1.0.0");
      expect(typeof CoreExports.MemoryStorage).toBe("function");
      expect(typeof CoreExports.LoadBalancedProvider).toBe("function");
      expect(typeof CoreExports.MemoryStreamFilter).toBe("function");
      expect(typeof CoreExports.KnowledgeService).toBe("function");
      expect(typeof CoreExports.InMemoryKnowledgeStore).toBe("function");
      expect((CoreExports as any).SQLiteStorage).toBeUndefined();
      expect((CoreExports as any).SQLiteKnowledgeStore).toBeUndefined();
    });
  });
});
