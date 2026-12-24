import { describe, expect, it, vi } from "vitest";
import {
  AIClient,
  MemoryStorage,
  ToolRegistry,
  createHttpMcpClient,
  createStdioMcpClient,
  mergeToolSpecs,
} from "../../src/index.js";
import * as core from "../../src/core.js";
import type {
  IProvider,
  McpLikeClient,
  ProviderChatRequest,
  ProviderChunkResponse,
  ToolSpec,
} from "../../src/index.js";

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
}

function sseResponse(events: string[], init?: ResponseInit): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(evt));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: init?.status ?? 200,
    headers: {
      "Content-Type": "text/event-stream",
      ...(init?.headers ?? {}),
    },
  });
}

function createScriptedFetchForMcp(options?: {
  sessionId?: string;
  tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  sse?: boolean;
  onCall?: (name: string, args: Record<string, unknown>, headers: Headers) => unknown;
  paginate?: boolean;
}) {
  const calls: Array<{
    method: string;
    url: string;
    body?: { method?: string; id?: number; params?: Record<string, unknown> };
    headers: Headers;
  }> = [];
  const tools = options?.tools ?? [
    {
      name: "search_places",
      description: "Search places via Google Maps",
      inputSchema: {
        type: "object",
        properties: { text_query: { type: "string" } },
        required: ["text_query"],
      },
    },
    {
      name: "compute_routes",
      description: "Compute routes between two places",
      inputSchema: { type: "object" },
    },
  ];
  const sessionId = options?.sessionId ?? "mcp-sess-1";

  const fetchMock: typeof globalThis.fetch = vi.fn(async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body, headers });

    if (method === "DELETE") {
      return new Response(null, { status: 204 });
    }

    if (body?.method === "initialize") {
      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-mcp", version: "1.0.0" },
          },
        },
        { headers: { "Mcp-Session-Id": sessionId } }
      );
    }

    if (body?.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }

    if (body?.method === "tools/list") {
      if (options?.paginate && !body?.params?.cursor) {
        return jsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: tools.slice(0, 1),
            nextCursor: "page-2",
          },
        });
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: options?.paginate ? tools.slice(1) : tools,
        },
      });
    }

    if (body?.method === "tools/call") {
      const toolName = String(body?.params?.name ?? "");
      const toolArgs = (body?.params?.arguments ?? {}) as Record<string, unknown>;
      const resultPayload = options?.onCall
        ? options.onCall(toolName, toolArgs, headers)
        : {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  places: [{ name: "Shibuya Ramen", query: toolArgs.text_query }],
                }),
              },
            ],
          };

      if (options?.sse) {
        return sseResponse([
          ": keepalive\r\n\r\n",
          `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\r\n\r\n`,
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: resultPayload })}\r\n\r\n`,
        ]);
      }

      return jsonResponse({
        jsonrpc: "2.0",
        id: body.id,
        result: resultPayload,
      });
    }

    return jsonResponse({ error: "unexpected" }, { status: 400 });
  });

  return { fetchMock, calls };
}

describe("ToolRegistry & HTTP MCP Client", () => {
  it("exports all tool registry and MCP HTTP helpers from ai-session/core (and keeps stdio Node-only)", () => {
    expect(typeof core.ToolRegistry).toBe("function");
    expect(typeof core.createHttpMcpClient).toBe("function");
    expect(typeof core.mergeToolSpecs).toBe("function");
    expect(typeof core.fromMcpClient).toBe("function");
    expect(typeof createStdioMcpClient).toBe("function");
    expect("createStdioMcpClient" in core).toBe(false);
  });

  describe("createHttpMcpClient", () => {
    it("performs initialize handshake, persists Mcp-Session-Id, paginates tools/list, parses SSE, and closes with DELETE", async () => {
      const { fetchMock, calls } = createScriptedFetchForMcp({
        sse: true,
        paginate: true,
      });

      const client = createHttpMcpClient({
        url: "https://example.com/mcp",
        apiKey: "secret-key",
        fetch: fetchMock,
      });

      // Concurrent initialize calls should coalesce into a single handshake
      await Promise.all([client.initialize(), client.initialize()]);
      expect(client.getSessionId()).toBe("mcp-sess-1");

      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(["search_places", "compute_routes"]);

      const res = await client.callTool({
        name: "search_places",
        arguments: { text_query: "ramen in Shibuya" },
      });
      expect(res.content?.[0]?.text).toContain("Shibuya Ramen");

      // Auth header defaults to Bearer token; session header persists
      const callReq = calls.find((c) => c.body?.method === "tools/call");
      expect(callReq?.headers.get("authorization")).toBe("Bearer secret-key");
      expect(callReq?.headers.get("mcp-session-id")).toBe("mcp-sess-1");

      await client.close();
      expect(client.getSessionId()).toBeUndefined();
      const deleteReq = calls.find((c) => c.method === "DELETE");
      expect(deleteReq?.headers.get("mcp-session-id")).toBe("mcp-sess-1");
    });

    it("supports custom apiKeyHeader and recovers once from HTTP 404 expired Mcp-Session-Id", async () => {
      let initCount = 0;
      let firstListAfterInit = true;
      const fetchMock: typeof globalThis.fetch = vi.fn(async (_url, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("x-goog-api-key")).toBe("gmaps-123");
        expect(headers.get("authorization")).toBeNull();

        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (body?.method === "initialize") {
          initCount++;
          return jsonResponse(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } },
            { headers: { "Mcp-Session-Id": `sid-${initCount}` } }
          );
        }
        if (body?.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body?.method === "tools/list") {
          if (firstListAfterInit) {
            firstListAfterInit = false;
            return new Response("Session expired", { status: 404 });
          }
          return jsonResponse({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "search_places" }] },
          });
        }
        return jsonResponse({}, { status: 400 });
      });

      const client = createHttpMcpClient({
        url: "https://remote-mcp.example.com/mcp",
        apiKey: "gmaps-123",
        apiKeyHeader: "X-Goog-Api-Key",
        fetch: fetchMock,
      });

      const listed = await client.listTools();
      expect(listed.tools).toEqual([{ name: "search_places" }]);
      expect(initCount).toBe(2);
      expect(client.getSessionId()).toBe("sid-2");
    });

    it("supports skipInitialize, redacts query credentials on errors, and aborts via signal/timeout", async () => {
      const errFetch: typeof globalThis.fetch = vi.fn(async () => new Response("nope", { status: 403 }));
      const client = createHttpMcpClient({
        url: "https://example.com/mcp?apiKey=SUPER_SECRET",
        skipInitialize: true,
        fetch: errFetch,
      });
      await expect(client.listTools()).rejects.toThrow(/403/);
      await expect(client.listTools()).rejects.not.toThrow(/SUPER_SECRET/);

      const slowFetch: typeof globalThis.fetch = vi.fn(
        async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            });
          })
      );
      const slowClient = createHttpMcpClient({
        url: "https://example.com/mcp",
        skipInitialize: true,
        timeoutMs: 30,
        fetch: slowFetch,
      });
      await expect(slowClient.callTool({ name: "x" })).rejects.toThrow(/timed out/i);
    });

    it("enforces timeout while reading a hanging SSE response body after 200 headers", async () => {
      const sseHangFetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => {
              controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      });

      const client = createHttpMcpClient({
        url: "https://sse.example.com/mcp",
        skipInitialize: true,
        timeoutMs: 40,
        fetch: sseHangFetch,
      });

      await expect(client.callTool({ name: "hang" })).rejects.toThrow(/timed out/i);
    });

    it("flushes split multibyte UTF-8 in SSE and wraps invalid JSON with redacted URL context", async () => {
      const encoder = new TextEncoder();
      const raw = encoder.encode(
        `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "東京ラーメン" }] } })}\n\n`
      );
      const splitIdx = raw.findIndex((b) => b >= 0xe0) + 1; // split mid-CJK char
      const utf8Fetch: typeof globalThis.fetch = vi.fn(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(raw.slice(0, splitIdx));
            controller.enqueue(raw.slice(splitIdx));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      });
      const utf8Client = createHttpMcpClient({
        url: "https://utf8.example.com/mcp",
        skipInitialize: true,
        fetch: utf8Fetch,
      });
      const res = await utf8Client.callTool({ name: "jp" });
      expect(res.content?.[0]?.text).toBe("東京ラーメン");

      const badJsonClient = createHttpMcpClient({
        url: "https://bad.example.com/mcp?token=SECRET_TOK",
        skipInitialize: true,
        fetch: async () =>
          new Response("not-json{", { status: 200, headers: { "Content-Type": "application/json" } }),
      });
      await expect(badJsonClient.listTools()).rejects.toThrow(/invalid JSON/i);
      await expect(badJsonClient.listTools()).rejects.not.toThrow(/SECRET_TOK/);
    });

    it("tears down zombie session if close() runs while initialize() is in flight", async () => {
      const deletedSids: string[] = [];
      let releaseInit!: () => void;
      const initGate = new Promise<void>((r) => {
        releaseInit = r;
      });
      const racingFetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
        if (init?.method === "DELETE") {
          const sid = new Headers(init.headers).get("mcp-session-id");
          if (sid) deletedSids.push(sid);
          return new Response(null, { status: 204 });
        }
        await initGate;
        return jsonResponse(
          { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } },
          { headers: { "Mcp-Session-Id": "zombie-sid" } }
        );
      });

      const client = createHttpMcpClient({
        url: "https://race.example.com/mcp",
        fetch: racingFetch,
      });
      const initPromise = client.initialize();
      await client.close();
      releaseInit();
      await initPromise;

      expect(client.getSessionId()).toBeUndefined();
      expect(deletedSids).toEqual(["zombie-sid"]);
    });
  });

  describe("ToolRegistry", () => {
    it("manages custom tools, MCP sources, atomic swap on re-register, and source removal", async () => {
      const closeOld = vi.fn();
      const closeNew = vi.fn();
      const registry = new ToolRegistry();

      const customTool: ToolSpec = {
        name: "ping",
        description: "Returns pong",
        execute: () => "pong",
      };
      registry.add(customTool, "core-utils");
      expect(registry.has("ping")).toBe(true);
      expect(registry.size).toBe(1);

      const oldMcp: McpLikeClient = {
        listTools: async () => ({ tools: [{ name: "alpha", description: "Old alpha" }] }),
        callTool: async () => ({ content: [{ type: "text", text: "old" }] }),
      };
      await registry.addMcp({ id: "ext", client: oldMcp, close: closeOld });
      expect(registry.getTools().map((t) => t.name)).toEqual(["ping", "alpha"]);
      expect(registry.getTools({ sources: ["ext"] }).map((t) => t.name)).toEqual(["alpha"]);
      expect(registry.getTools({ exclude: ["alpha"] }).map((t) => t.name)).toEqual(["ping"]);

      // Failed re-registration must leave existing tools untouched and close the failed client
      const failingClose = vi.fn();
      const failingMcp: McpLikeClient = {
        listTools: async () => {
          throw new Error("network down");
        },
        callTool: async () => ({}),
      };
      await expect(
        registry.addMcp({ id: "ext", client: failingMcp, close: failingClose })
      ).rejects.toThrow(/network down/);
      expect(registry.has("alpha")).toBe(true);
      expect(closeOld).not.toHaveBeenCalled();

      // Successful re-registration replaces tools cleanly and closes the old client
      const newMcp: McpLikeClient = {
        listTools: async () => ({ tools: [{ name: "beta", description: "New beta" }] }),
        callTool: async () => ({ content: [{ type: "text", text: "new" }] }),
      };
      await registry.addMcp({ id: "ext", client: newMcp, close: closeNew });
      expect(registry.has("alpha")).toBe(false);
      expect(registry.has("beta")).toBe(true);
      expect(closeOld).toHaveBeenCalledTimes(1);

      const removed = await registry.removeSource("ext");
      expect(removed).toBe(1);
      expect(closeNew).toHaveBeenCalledTimes(1);
      expect(registry.list()).toEqual([
        { name: "ping", description: "Returns pong", source: { kind: "custom", id: "core-utils" } },
      ]);

      const merged = mergeToolSpecs([customTool], [{ name: "ping", description: "Override" }, { name: "extra" }]);
      expect(merged?.map((t) => `${t.name}:${t.description ?? ""}`)).toEqual(["ping:Override", "extra:"]);
    });

    it("coalesces concurrent ready() calls and re-queues failed MCP configs for retry", async () => {
      let shouldFail = true;
      const listTools = vi.fn(async () => {
        if (shouldFail) throw new Error("temp error");
        return { tools: [{ name: "lookup" }] };
      });
      const registry = new ToolRegistry({
        mcp: [{ id: "flaky", client: { listTools, callTool: async () => ({}) } }],
      });

      await expect(Promise.all([registry.ready(), registry.ready()])).rejects.toThrow(/temp error/);
      expect(listTools).toHaveBeenCalledTimes(1);
      expect(registry.hasPendingMcp).toBe(true);

      shouldFail = false;
      await registry.ready();
      expect(registry.has("lookup")).toBe(true);
      expect(registry.hasPendingMcp).toBe(false);
    });

    it("derives distinct source IDs for same-host MCP paths and warns on cross-source tool name collision", async () => {
      const warn = vi.fn();
      const { fetchMock: fetchA } = createScriptedFetchForMcp({
        tools: [
          { name: "search", description: "Server A search" },
          { name: "only_a", description: "Server A unique tool" },
        ],
      });
      const { fetchMock: fetchB } = createScriptedFetchForMcp({
        tools: [
          { name: "search", description: "Server B search" },
          { name: "only_b", description: "Server B unique tool" },
        ],
      });
      const registry = new ToolRegistry({ logger: { warn } });

      await registry.addMcp({ url: "https://mcp.example.com/service-a/", fetch: fetchA });
      await registry.addMcp({ url: "https://mcp.example.com/service-b", fetch: fetchB });

      expect(registry.getSourceIds().sort()).toEqual([
        "mcp.example.com/service-a",
        "mcp.example.com/service-b",
      ]);
      expect(registry.has("only_a")).toBe(true);
      expect(registry.has("only_b")).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/prefix/i);
    });

    it("closes an owned MCP source automatically when its last remaining tool is overwritten by another source", async () => {
      const closeA = vi.fn();
      const closeB = vi.fn();
      const registry = new ToolRegistry();

      await registry.addMcp({
        id: "srv-a",
        client: {
          listTools: async () => ({ tools: [{ name: "shared_tool" }] }),
          callTool: async () => ({ content: [{ type: "text", text: "a" }] }),
        },
        close: closeA,
      });
      await registry.addMcp({
        id: "srv-b",
        client: {
          listTools: async () => ({ tools: [{ name: "shared_tool" }] }),
          callTool: async () => ({ content: [{ type: "text", text: "b" }] }),
        },
        close: closeB,
      });

      expect(closeA).toHaveBeenCalledTimes(1);
      expect(closeB).not.toHaveBeenCalled();
      expect(registry.getSourceIds()).toEqual(["srv-b"]);
      await registry.close();
      expect(closeB).toHaveBeenCalledTimes(1);
    });

    it("degrades gracefully with mcpInitPolicy: 'warn' and recovers via retryFailedMcp()", async () => {
      const warn = vi.fn();
      let failBad = true;
      const registry = new ToolRegistry({
        logger: { warn },
        mcpInitPolicy: "warn",
        tools: [{ name: "local_ok", execute: () => "ok" }],
        mcp: [
          {
            id: "good",
            client: {
              listTools: async () => ({ tools: [{ name: "remote_ok" }] }),
              callTool: async () => ({ content: [{ type: "text", text: "remote" }] }),
            },
          },
          {
            id: "flaky",
            client: {
              listTools: async () => {
                if (failBad) throw new Error("down");
                return { tools: [{ name: "recovered" }] };
              },
              callTool: async () => ({ content: [{ type: "text", text: "back" }] }),
            },
          },
        ],
      });

      await registry.ready();
      expect(registry.has("local_ok")).toBe(true);
      expect(registry.has("remote_ok")).toBe(true);
      expect(registry.has("recovered")).toBe(false);
      expect(registry.getStats().failedMcp).toBe(1);
      expect(registry.getStats().pendingMcp).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);

      // Subsequent ready() does not stall re-calling failed config
      await registry.ready();
      expect(warn).toHaveBeenCalledTimes(1);

      // Explicit retry recovers once upstream is back
      failBad = false;
      await registry.retryFailedMcp();
      expect(registry.has("recovered")).toBe(true);
      expect(registry.getStats().failedMcp).toBe(0);
    });
  });

  describe("createStdioMcpClient (Node-only)", () => {
    it("speaks line-delimited JSON-RPC 2.0 over stdio and closes the subprocess cleanly", async () => {
      const script = [
        'let buf = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (chunk) => {',
        '  buf += chunk;',
        '  const lines = buf.split(/\\r?\\n/);',
        '  buf = lines.pop() || "";',
        '  for (const line of lines) {',
        '    if (!line.trim()) continue;',
        '    const msg = JSON.parse(line);',
        '    if (msg.method === "initialize") {',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }) + "\\n");',
        '    } else if (msg.method === "tools/list") {',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "Echo input", inputSchema: { type: "object" } }] } }) + "\\n");',
        '    } else if (msg.method === "tools/call") {',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "echo:" + String(msg.params?.arguments?.text ?? "") }] } }) + "\\n");',
        '    }',
        '  }',
        '});',
      ].join("\n");

      const stdio = createStdioMcpClient({
        command: process.execPath,
        args: ["-e", script],
        timeoutMs: 5000,
      });

      const registry = new ToolRegistry();
      await registry.addMcp({ id: "local-stdio", client: stdio, close: () => stdio.close() });
      expect(registry.has("echo")).toBe(true);

      const tool = registry.get("echo")!;
      const result = await tool.execute?.(
        { text: "hello" },
        { callId: "c1", toolName: "echo", userId: "u1", sessionId: "s1" }
      );
      expect(result).toBe("echo:hello");

      await registry.close();
      await expect(stdio.callTool({ name: "echo" })).rejects.toThrow(/closed/i);
    });
  });

  describe("AIClient & Session integration", () => {
    it("auto-connects declarative remote MCP, lets AI call MCP + local tools, merges/isolates per session, and closes cleanly", async () => {
      const { fetchMock, calls } = createScriptedFetchForMcp();
      const seenRequests: ProviderChatRequest[] = [];

      const provider: IProvider = {
        protocol: "mock",
        async chat(req) {
          seenRequests.push(req);
          const hasToolResult = req.messages.some((m) => m.role === "tool");
          if (
            !hasToolResult &&
            req.tools?.some((t) => t.name === "search_places") &&
            req.tools?.some((t) => t.name === "currency_convert")
          ) {
            return {
              role: "assistant",
              content: "",
              toolCalls: [
                {
                  id: "tc_1",
                  name: "search_places",
                  arguments: { text_query: "ramen in Shibuya" },
                },
                {
                  id: "tc_2",
                  name: "currency_convert",
                  arguments: { amount: 1500 },
                },
              ],
            };
          }
          const toolContent = req.messages
            .filter((m) => m.role === "tool")
            .map((m) => `${m.name}:${String(m.content)}`)
            .join(" | ");
          return {
            role: "assistant",
            content: toolContent ? `Done -> ${toolContent}` : "No tools used",
          };
        },
        async chatStream(req): Promise<AsyncIterable<ProviderChunkResponse>> {
          seenRequests.push(req);
          const hasStreamToolResult = req.messages.some(
            (m) => m.role === "tool" && m.toolCallId === "stc_1"
          );
          if (!hasStreamToolResult && req.tools?.some((t) => t.name === "search_places")) {
            return (async function* () {
              yield {
                delta: "",
                done: true,
                toolCalls: [
                  { id: "stc_1", name: "search_places", arguments: { text_query: "coffee Tokyo" } },
                ],
              };
            })();
          }
          return (async function* () {
            yield { delta: "Streamed OK", done: true };
          })();
        },
      };

      const ai = new AIClient({
        provider,
        storage: new MemoryStorage(),
        tools: [
          {
            name: "currency_convert",
            description: "Convert JPY to USD",
            parameters: { type: "object", properties: { amount: { type: "number" } } },
            execute: ({ amount }) => ({ usd: Number(amount) / 150 }),
          },
        ],
        mcp: [
          {
            id: "places-mcp",
            url: "https://places-mcp.example.com/mcp",
            apiKey: "test-google-key",
            apiKeyHeader: "X-Goog-Api-Key",
            include: ["search_places"],
            fetch: fetchMock,
          },
        ],
      });

      // Health reflects queued MCP before first turn
      const healthBefore = await ai.getHealth();
      expect(healthBefore.tools).toEqual({ count: 1, sources: [], pendingMcp: 1, failedMcp: 0 });

      // Session created BEFORE adding extra tool still sees dynamically added tools
      const s1 = ai.session({
        userId: "u1",
        sessionId: "s1",
        tools: [{ name: "session_only", description: "Session local tool", execute: () => "hi" }],
      });
      ai.tools.add({ name: "added_later", description: "Dynamic tool", execute: () => "later" });

      const r1 = await s1.chat("Find ramen in Shibuya and convert 1500 JPY");
      expect(r1.toolRounds).toBe(1);
      expect(r1.content).toContain("Shibuya Ramen");
      expect(r1.content).toContain('"usd":10');

      const sentNames = seenRequests[0].tools?.map((t) => t.name) ?? [];
      expect(sentNames).toEqual(
        expect.arrayContaining(["currency_convert", "search_places", "session_only", "added_later"])
      );
      const mcpToolCall = calls.find((c) => c.body?.method === "tools/call");
      expect(mcpToolCall?.headers.get("x-goog-api-key")).toBe("test-google-key");

      // Health updated after lazy MCP connection
      const healthAfter = await ai.getHealth();
      expect(healthAfter.tools?.pendingMcp).toBe(0);
      expect(healthAfter.tools?.sources).toContain("places-mcp");
      expect(healthAfter.tools?.count).toBe(3);

      // Isolated session opts out of client-wide tools
      const isolated = ai.session({
        userId: "u1",
        sessionId: "s_iso",
        inheritClientTools: false,
      });
      seenRequests.length = 0;
      const rIso = await isolated.chat("Hello");
      expect(rIso.content).toBe("No tools used");
      expect(seenRequests[0].tools).toBeUndefined();

      // Per-turn options.tools still overrides effective session tools
      seenRequests.length = 0;
      await s1.chat("Override test", {
        tools: [{ name: "only_this", description: "override", execute: () => "ok" }],
      });
      expect(seenRequests[0].tools?.map((t) => t.name)).toEqual(["only_this"]);

      // chatJson does NOT implicitly inherit client tools
      seenRequests.length = 0;
      const jsonProvider: IProvider = {
        protocol: "mock",
        async chat(req) {
          seenRequests.push(req);
          return { role: "assistant", content: '{"ok":true}' };
        },
        async chatStream() {
          return (async function* () {
            yield { delta: "", done: true };
          })();
        },
      };
      const aiJson = new AIClient({
        provider: jsonProvider,
        storage: new MemoryStorage(),
        tools: [{ name: "should_not_leak", execute: () => "x" }],
      });
      const sJson = aiJson.session({ userId: "u1", sessionId: "sj" });
      await sJson.chatJson<{ ok: boolean }>("return ok");
      expect(seenRequests[0].tools).toBeUndefined();

      // Streaming with autoExecuteTools executes client MCP tool
      const sStream = await ai.loadSession("u1", "s1");
      expect(sStream).not.toBeNull();
      const events: string[] = [];
      let streamedText = "";
      for await (const chunk of await sStream!.stream("coffee in Tokyo", { autoExecuteTools: true })) {
        if (chunk.toolEvent) events.push(`${chunk.toolEvent.type}:${chunk.toolEvent.call.name}`);
        if (chunk.delta) streamedText += chunk.delta;
      }
      expect(events).toEqual(["call:search_places", "result:search_places"]);
      expect(streamedText).toBe("Streamed OK");

      // closeAsync sends DELETE to the owned MCP HTTP session
      await ai.closeAsync();
      expect(calls.some((c) => c.method === "DELETE")).toBe(true);
    });

    it("does not pollute session history if lazy MCP initialization fails", async () => {
      const provider: IProvider = {
        protocol: "mock",
        async chat() {
          return { role: "assistant", content: "never reached" };
        },
        async chatStream() {
          return (async function* () {
            yield { delta: "", done: true };
          })();
        },
      };

      const ai = new AIClient({
        provider,
        storage: new MemoryStorage(),
        mcp: [
          {
            id: "bad-mcp",
            url: "https://bad-mcp.example.com/mcp",
            apiKey: "bad-key",
            apiKeyHeader: "X-API-Key",
            fetch: async () => new Response("Unauthorized", { status: 401 }),
          },
        ],
      });

      const session = ai.session({ userId: "u1", sessionId: "s_fail" });
      await expect(session.chat("find places")).rejects.toThrow(/401/);
      expect(await session.getHistory()).toEqual([]);
    });
  });
});
