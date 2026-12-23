import { describe, expect, it, vi } from "vitest";
import {
  AIClient,
  AnthropicProvider,
  ContextManager,
  GeminiProvider,
  MemoryStorage,
  bytesToBase64,
  createImagePart,
  fromMcpClient,
  parseDataUrl,
  pruneHistoricalImages,
} from "../../src/index.js";
import type { IProvider, McpLikeClient, ProviderChunkResponse } from "../../src/index.js";

describe("High-Value Zero-Dependency DX Features", () => {
  describe("fromMcpClient (zero-dependency MCP adapter)", () => {
    it("adapts listTools/callTool with include/exclude, prefix, error handling, and timeout", async () => {
      const callTool = vi.fn(async ({ name, arguments: args }: { name: string; arguments?: Record<string, unknown> }) => {
        if (name === "slow") {
          await new Promise((r) => setTimeout(r, 200));
          return { content: [{ type: "text", text: "late" }] };
        }
        if (name === "fail") {
          return { isError: true, content: [{ type: "text", text: "boom" }] };
        }
        return { content: [{ type: "text", text: `ok:${String(args?.city ?? "")}` }] };
      });

      const mcp: McpLikeClient = {
        listTools: async () => ({
          tools: [
            { name: "weather", description: "Get weather", inputSchema: { type: "object" } },
            { name: "fail", description: "Fail tool" },
            { name: "slow", description: "Slow tool" },
            { name: "secret", description: "Excluded tool" },
          ],
        }),
        callTool,
      };

      const tools = await fromMcpClient(mcp, {
        include: ["weather", "fail", "slow", "secret"],
        exclude: ["secret"],
        prefix: "mcp_",
        timeoutMs: 40,
      });

      expect(tools.map((t) => t.name)).toEqual(["mcp_weather", "mcp_fail", "mcp_slow"]);

      const ctx = { callId: "1", toolName: "mcp_weather", userId: "u1", sessionId: "s1" };
      expect(await tools[0].execute?.({ city: "Tokyo" }, ctx)).toBe("ok:Tokyo");
      expect(callTool).toHaveBeenCalledWith({ name: "weather", arguments: { city: "Tokyo" } });
      expect(await tools[1].execute?.({}, ctx)).toEqual({ error: "boom" });
      await expect(tools[2].execute?.({}, ctx)).rejects.toThrow(/timed out/i);
    });
  });

  describe("Multimodal helpers & provider alignment", () => {
    it("parses lenient data URIs and encodes Uint8Array across Anthropic and Gemini", async () => {
      const raw = new Uint8Array([137, 80, 78, 71]);
      const b64 = bytesToBase64(raw);
      const part = createImagePart(raw, { mimeType: "image/png", detail: "low" });
      expect(part.type).toBe("image_url");
      expect(part.image_url.detail).toBe("low");
      expect(part.image_url.url).toBe(`data:image/png;base64,${b64}`);

      const parsed = parseDataUrl(`DATA:image/PNG;charset=utf-8;BASE64, ${b64.slice(0, 4)}\n${b64.slice(4)}`);
      expect(parsed).toEqual({ mimeType: "image/png", data: b64 });

      let anthropicBody: any;
      const anthropic = new AnthropicProvider({
        protocol: "anthropic",
        baseUrl: "https://api.anthropic.com",
        apiKey: "k",
        model: "claude-sonnet-4-5",
        fetch: async (_u, init) => {
          anthropicBody = JSON.parse(String(init?.body));
          return new Response(
            JSON.stringify({ content: [{ type: "text", text: "seen" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        },
      });
      await anthropic.chat({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "describe" },
              { type: "image_url", image_url: { url: `DATA:image/png;charset=binary;base64, ${b64}` } },
            ],
          },
        ],
      });
      expect(anthropicBody.messages[0].content[1]).toEqual({
        type: "image",
        source: { type: "base64", media_type: "image/png", data: b64 },
      });

      let geminiBody: any;
      const gemini = new GeminiProvider({
        protocol: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com",
        apiKey: "k",
        model: "gemini-2.5-flash",
        fetch: async (_u, init) => {
          geminiBody = JSON.parse(String(init?.body));
          return new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{ text: "seen" }] } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        },
      });
      await gemini.chat({
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}\n` } }],
          },
        ],
      });
      expect(geminiBody.contents[0].parts[0]).toEqual({
        inlineData: { mimeType: "image/jpeg", data: b64 },
      });
    });
  });

  describe("Historical image pruning", () => {
    it("omits older images in projected context without mutating persisted session history", async () => {
      const messages = [
        { id: "m1", role: "user" as const, content: [{ type: "text", text: "old" }, createImagePart("data:image/png;base64,OLD1")], createdAt: 1 },
        { id: "m2", role: "assistant" as const, content: "got old", createdAt: 2 },
        { id: "m3", role: "user" as const, content: [{ type: "text", text: "mid" }, createImagePart("data:image/png;base64,MID2")], createdAt: 3 },
        { id: "m4", role: "user" as const, content: [{ type: "text", text: "new" }, createImagePart("data:image/png;base64,NEW3")], createdAt: 4 },
      ];

      const pruned = pruneHistoricalImages(messages, { keepRecentImageMessages: 1 });
      expect(pruned[0].content).toEqual([
        { type: "text", text: "old" },
        { type: "text", text: "[image omitted from earlier turn]" },
      ]);
      expect(pruned[2].content).toEqual([
        { type: "text", text: "mid" },
        { type: "text", text: "[image omitted from earlier turn]" },
      ]);
      expect(pruned[3].content).toEqual(messages[3].content);

      // Original array must stay completely untouched
      expect((messages[0].content as any[])[1].type).toBe("image_url");

      const ctx = new ContextManager({
        maxContextTokens: 4000,
        autoCompact: false,
        keepRecentImageMessages: 1,
        omittedImagePlaceholder: "[img removed]",
      });
      const mockProvider: IProvider = {
        protocol: "openai",
        chat: async () => ({ role: "assistant", content: "ok" }),
        chatStream: async () => (async function* () {})(),
      };
      const built = await ctx.buildContext(
        { userId: "u1", sessionId: "s1", messages, createdAt: 1, updatedAt: 4 },
        mockProvider
      );
      expect((built.messages[0].content as any[])[1]).toEqual({ type: "text", text: "[img removed]" });
      expect((built.messages[3].content as any[])[1].type).toBe("image_url");
      expect((messages[0].content as any[])[1].type).toBe("image_url");
    });
  });

  describe("Streaming autoExecuteTools loop", () => {
    it("streams text deltas, executes tool rounds, emits toolEvent, and persists full history", async () => {
      let round = 0;
      const provider: IProvider = {
        protocol: "openai",
        chat: async () => ({ role: "assistant", content: "unused" }),
        chatStream: async (req) => {
          round++;
          if (round === 1) {
            return (async function* (): AsyncGenerator<ProviderChunkResponse> {
              yield { delta: "Let me check...", role: "assistant", done: false };
              yield {
                delta: "",
                role: "assistant",
                done: true,
                stopReason: "tool_calls",
                toolCalls: [{ id: "tc_1", name: "lookup", arguments: { key: "price" } }],
                usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              };
            })();
          }
          expect(req.messages.some((m) => m.role === "tool" && m.toolCallId === "tc_1")).toBe(true);
          return (async function* (): AsyncGenerator<ProviderChunkResponse> {
            yield { delta: "Price is ", role: "assistant", done: false };
            yield { delta: "$42", role: "assistant", done: false };
            yield {
              delta: "",
              role: "assistant",
              done: true,
              stopReason: "stop",
              usage: { promptTokens: 20, completionTokens: 4, totalTokens: 24 },
            };
          })();
        },
      };

      const client = new AIClient({ provider, storage: new MemoryStorage() });
      const session = client.session({
        userId: "u1",
        sessionId: "s-stream-tools",
        tools: [
          {
            name: "lookup",
            description: "Lookup value",
            parameters: { type: "object" },
            execute: async (args) => ({ key: args.key, value: "$42" }),
          },
        ],
      });

      const chunks: ProviderChunkResponse[] = [];
      for await (const c of await session.chatStream("What is the price?", {
        autoExecuteTools: true,
      })) {
        chunks.push(c);
      }

      expect(round).toBe(2);
      expect(chunks.map((c) => c.delta).join("")).toBe("Let me check...Price is $42");
      expect(chunks.filter((c) => c.done)).toHaveLength(1);

      const toolEvents = chunks.map((c) => c.toolEvent).filter(Boolean);
      expect(toolEvents.map((e) => e!.type)).toEqual(["call", "result"]);
      expect(toolEvents[1]?.result).toContain("$42");

      const history = await session.getHistory();
      expect(history.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
      expect(history[3].content).toBe("Price is $42");
    });

    it("keeps default autoExecuteTools: false behavior unchanged", async () => {
      let calls = 0;
      const execute = vi.fn(async () => "never");
      const provider: IProvider = {
        protocol: "openai",
        chat: async () => ({ role: "assistant", content: "unused" }),
        chatStream: async () => {
          calls++;
          return (async function* (): AsyncGenerator<ProviderChunkResponse> {
            yield {
              delta: "",
              role: "assistant",
              done: true,
              toolCalls: [{ id: "tc_1", name: "t", arguments: {} }],
            };
          })();
        },
      };
      const client = new AIClient({ provider, storage: new MemoryStorage() });
      const session = client.session({
        userId: "u1",
        sessionId: "s-no-auto",
        tools: [{ name: "t", execute }],
      });
      for await (const _ of await session.chatStream("hi")) {
        // consume
      }
      expect(calls).toBe(1);
      expect(execute).not.toHaveBeenCalled();
    });
  });
});
