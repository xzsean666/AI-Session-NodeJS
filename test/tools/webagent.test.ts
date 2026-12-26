import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { InMemoryExternalCacheStore } from "../../src/storage/external-cache-store-inmemory.js";
import { ExternalCacheService } from "../../src/knowledge/external-cache-service.js";
import { ToolRegistry } from "../../src/tools/tool-registry.js";
import { executeToolCallsBatch, prepareTools } from "../../src/session/session-helpers.js";
import { InvalidRequestError } from "../../src/types/errors.js";
import {
  createWebAgentTools,
  type WebAgentClientLike,
} from "../../src/tools/webagent.js";

const ROOT = path.resolve(__dirname, "../..");

function makeFakeWebAgentModules(options?: {
  withToolset?: boolean;
  searchResult?: (args: Record<string, unknown>) => unknown;
  fetchResult?: (args: Record<string, unknown>) => unknown;
}) {
  const closeSpy = vi.fn(async () => {});
  const searchSpy = vi.fn(async (args: Record<string, unknown>) =>
    options?.searchResult
      ? options.searchResult(args)
      : {
          ok: true,
          query: String(args.query ?? ""),
          untrustedExternalData: true,
          results: [
            {
              title: "TS 5.8",
              url: "https://example.com/ts-58",
              snippet: "TypeScript 5.8 release notes",
              engines: ["mdn"],
            },
          ],
          elapsedMs: 12,
        }
  );
  const fetchSpy = vi.fn(async (args: Record<string, unknown>) =>
    options?.fetchResult
      ? options.fetchResult(args)
      : {
          ok: true,
          url: String(args.url ?? ""),
          untrustedExternalData: true,
          title: "TS 5.8",
          markdown: "# TypeScript 5.8 Release Notes",
          truncated: false,
          elapsedMs: 15,
        }
  );

  class FakeWebAgentClient implements WebAgentClientLike {
    options: unknown;
    constructor(opts?: unknown) {
      this.options = opts;
    }
    search = searchSpy;
    fetch = fetchSpy;
    close = closeSpy;
  }

  const createWebSearchTool = (
    client: WebAgentClientLike,
    toolOpts: { onResultUrls?: (urls: string[]) => void; name?: string } = {}
  ) => ({
    name: toolOpts.name ?? "web_search",
    description: "Search the web",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    execute: async (args: Record<string, unknown>) => {
      const res = (await client.search(args)) as {
        ok?: boolean;
        results?: Array<{ url: string }>;
      };
      if (res?.ok && Array.isArray(res.results)) {
        toolOpts.onResultUrls?.(res.results.map((r) => r.url));
      }
      return res;
    },
  });

  const createWebFetchTool = (
    client: { fetch(input: Record<string, unknown>): Promise<unknown> },
    fetchOpts: {
      name?: string;
      allowedUrls?: ReadonlySet<string>;
      urlValidator?: (url: string) => boolean;
    } = {}
  ) => ({
    name: fetchOpts.name ?? "web_fetch",
    description: "Fetch a web page",
    parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    execute: async (args: Record<string, unknown>) => {
      const url = String(args.url ?? "");
      if (fetchOpts.allowedUrls && !fetchOpts.allowedUrls.has(url)) {
        return {
          ok: false,
          url,
          untrustedExternalData: true,
          markdown: "",
          truncated: false,
          elapsedMs: 1,
          error: { code: "INVALID_SEARCH_INPUT", message: "blocked", retryable: false },
        };
      }
      if (fetchOpts.urlValidator && !fetchOpts.urlValidator(url)) {
        return {
          ok: false,
          url,
          untrustedExternalData: true,
          markdown: "",
          truncated: false,
          elapsedMs: 1,
          error: { code: "INVALID_SEARCH_INPUT", message: "blocked by validator", retryable: false },
        };
      }
      return client.fetch(args);
    },
  });

  const createWebAgentToolset = options?.withToolset
    ? (
        client: WebAgentClientLike,
        opts: {
          includeFetch?: boolean;
          restrictFetchToSearchResults?: boolean;
          maxSeenUrls?: number;
          toolOptions?: { onResultUrls?: (urls: string[]) => void; name?: string };
          fetchToolOptions?: { name?: string };
        } = {}
      ) => {
        const seenUrls = new Set<string>();
        const max = Math.max(1, opts.maxSeenUrls ?? 2000);
        const recordUrls = (urls: Iterable<string>) => {
          for (const u of urls) {
            if (seenUrls.has(u)) seenUrls.delete(u);
            seenUrls.add(u);
            while (seenUrls.size > max) {
              const first = seenUrls.values().next().value;
              if (first === undefined) break;
              seenUrls.delete(first);
            }
          }
        };
        const searchTool = createWebSearchTool(client, {
          ...opts.toolOptions,
          onResultUrls: (urls) => {
            recordUrls(urls);
            opts.toolOptions?.onResultUrls?.(urls);
          },
        });
        const fetchTool =
          (opts.includeFetch ?? true) && typeof client.fetch === "function"
            ? createWebFetchTool(
                { fetch: (input) => client.fetch!(input) },
                {
                  ...opts.fetchToolOptions,
                  ...(opts.restrictFetchToSearchResults ? { allowedUrls: seenUrls } : {}),
                }
              )
            : undefined;
        return {
          searchTool,
          ...(fetchTool ? { fetchTool } : {}),
          tools: fetchTool ? [searchTool, fetchTool] : [searchTool],
          seenUrls,
          recordUrls,
        };
      }
    : undefined;

  return {
    closeSpy,
    searchSpy,
    fetchSpy,
    mainMod: { WebAgentClient: FakeWebAgentClient },
    adapterMod: {
      createWebSearchTool,
      createWebFetchTool,
      ...(createWebAgentToolset ? { createWebAgentToolset } : {}),
    },
  };
}

describe("ai-session/tools/webagent & ToolRegistry closers", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock("webagent-kit");
    vi.doUnmock("webagent-kit/adapters/agent");
  });

  it("throws an actionable InvalidRequestError when webagent-kit is not installed", async () => {
    await expect(createWebAgentTools()).rejects.toThrow(InvalidRequestError);
    await expect(createWebAgentTools()).rejects.toThrow(/allowBuilds/);
  });

  it("ToolRegistry.addMany binds closer, replaces old closer, and runs idempotently", async () => {
    const registry = new ToolRegistry();
    const close1 = vi.fn(async () => {});
    const close2 = vi.fn(async () => {});

    registry.addMany([{ name: "t1" }], "src-a", { close: close1 });
    // Replacing same sourceId closes the previous closer
    registry.addMany([{ name: "t1" }], "src-a", { close: close2 });
    expect(close1).toHaveBeenCalledTimes(1);
    expect(close2).not.toHaveBeenCalled();

    await registry.removeSource("src-a");
    expect(close2).toHaveBeenCalledTimes(1);
    expect(registry.size).toBe(0);

    // Calling close() again does not double-close
    await registry.close();
    expect(close2).toHaveBeenCalledTimes(1);
  });

  it("ExternalCacheService never caches { ok: false, error: { ... } } object errors", () => {
    const store = new InMemoryExternalCacheStore();
    const cache = new ExternalCacheService(store);
    const spec = { name: "web_search", knowledgeCache: true };

    const savedErr = cache.saveToolResult({
      spec,
      args: { query: "broken" },
      rawResult: {
        ok: false,
        error: { code: "TIMEOUT", message: "timed out", retryable: true },
      },
      serializedResult: JSON.stringify({
        ok: false,
        error: { code: "TIMEOUT", message: "timed out", retryable: true },
      }),
    });
    expect(savedErr).toBeNull();

    const savedOk = cache.saveToolResult({
      spec,
      args: { query: "works" },
      rawResult: { ok: true, results: [] },
      serializedResult: JSON.stringify({ ok: true, results: [] }),
    });
    expect(savedOk).not.toBeNull();
  });

  it("attaches owned client, extracts sources into knowledgeCache, hydrates seenUrls on cache hit, and closes cleanly", async () => {
    const fakes = makeFakeWebAgentModules({ withToolset: true });
    vi.doMock("webagent-kit", () => fakes.mainMod);
    vi.doMock("webagent-kit/adapters/agent", () => fakes.adapterMod);
    const { attachWebAgentTools } = await import("../../src/tools/webagent.js");

    const registry = new ToolRegistry();
    const handle = await attachWebAgentTools(registry, {
      clientOptions: { defaultTimeoutMs: 12_000 },
      restrictFetchToSearchResults: true,
      knowledgeCache: true,
    });

    expect(handle.ownsClient).toBe(true);
    expect(registry.getSourceIds()).toContain("webagent-kit");
    expect(registry.has("web_search")).toBe(true);
    expect(registry.has("web_fetch")).toBe(true);

    const store = new InMemoryExternalCacheStore();
    const externalCache = new ExternalCacheService(store);
    const { toolMap } = prepareTools(registry.getTools());

    // First search populates cache + seenUrls
    const r1 = await executeToolCallsBatch({
      calls: [{ id: "c1", name: "web_search", arguments: { query: "TypeScript 5.8" } }],
      toolMap,
      userId: "u1",
      sessionId: "s1",
      round: 0,
      externalCache,
    });
    expect(r1).toHaveLength(1);
    expect(fakes.searchSpy).toHaveBeenCalledTimes(1);

    const stats = externalCache.getStats();
    expect(stats.entries).toBe(1);
    const cached = externalCache.search({ query: "TypeScript 5.8", minScore: 0 });
    expect(cached[0]?.entry.sourceName).toBe("webagent:web_search");
    expect(cached[0]?.entry.sources).toEqual([
      { url: "https://example.com/ts-58", title: "TS 5.8" },
    ]);

    // Simulate a fresh process/toolset sharing the same externalCache:
    // seenUrls starts empty, but exact cache hit must hydrate it!
    const registry2 = new ToolRegistry();
    const handle2 = await attachWebAgentTools(registry2, {
      restrictFetchToSearchResults: true,
      knowledgeCache: true,
    });
    expect(handle2.seenUrls.size).toBe(0);
    const { toolMap: toolMap2 } = prepareTools(registry2.getTools());

    await executeToolCallsBatch({
      calls: [{ id: "c2", name: "web_search", arguments: { query: "TypeScript 5.8" } }],
      toolMap: toolMap2,
      userId: "u1",
      sessionId: "s2",
      round: 0,
      externalCache,
    });
    // Cache hit bypassed live search!
    expect(fakes.searchSpy).toHaveBeenCalledTimes(1);
    // Yet seenUrls was hydrated so web_fetch succeeds!
    expect(handle2.seenUrls.has("https://example.com/ts-58")).toBe(true);

    const fetchRes = await executeToolCallsBatch({
      calls: [{ id: "c3", name: "web_fetch", arguments: { url: "https://example.com/ts-58" } }],
      toolMap: toolMap2,
      userId: "u1",
      sessionId: "s2",
      round: 1,
      externalCache,
    });
    expect(JSON.parse(fetchRes[0].serialized).ok).toBe(true);
    expect(fakes.fetchSpy).toHaveBeenCalledTimes(1);

    await registry.close();
    await registry2.close();
    expect(fakes.closeSpy).toHaveBeenCalledTimes(2);
  });

  it("uses fallback wiring when webagent-kit lacks createWebAgentToolset and does not close caller-owned client", async () => {
    const fakes = makeFakeWebAgentModules({ withToolset: false });
    vi.doMock("webagent-kit/adapters/agent", () => fakes.adapterMod);
    const { attachWebAgentTools } = await import("../../src/tools/webagent.js");

    const externalClient = new fakes.mainMod.WebAgentClient();
    const registry = new ToolRegistry();

    const handle = await attachWebAgentTools({ tools: registry }, {
      client: externalClient,
      restrictFetchToSearchResults: true,
      maxSeenUrls: 1,
    });

    expect(handle.ownsClient).toBe(false);
    expect(registry.has("web_search")).toBe(true);
    expect(registry.has("web_fetch")).toBe(true);

    const blocked = (await handle.fetchTool!.execute!(
      { url: "https://example.com/ts-58" },
      { callId: "1", toolName: "web_fetch", userId: "u1", sessionId: "s1" }
    )) as { ok: boolean };
    expect(blocked.ok).toBe(false);

    await handle.searchTool.execute!(
      { query: "ts" },
      { callId: "2", toolName: "web_search", userId: "u1", sessionId: "s1" }
    );
    const allowed = (await handle.fetchTool!.execute!(
      { url: "https://example.com/ts-58" },
      { callId: "3", toolName: "web_fetch", userId: "u1", sessionId: "s1" }
    )) as { ok: boolean };
    expect(allowed.ok).toBe(true);

    // Caller owns externalClient, so registry.close() must NOT close it
    await registry.close();
    expect(fakes.closeSpy).not.toHaveBeenCalled();
  });

  it("defaults idleTimeoutSeconds to 0, supports prewarm, and reports { ok: false } envelopes in onToolCall", async () => {
    const fakes = makeFakeWebAgentModules({ withToolset: true });
    const ensureReadySpy = vi.fn(async () => ({ mode: "local", baseUrl: "http://127.0.0.1:19999" }));
    const capturedOptions: unknown[] = [];
    class CapturingClient extends fakes.mainMod.WebAgentClient {
      constructor(opts?: unknown) {
        super(opts);
        capturedOptions.push(opts);
      }
      ensureReady = ensureReadySpy;
    }

    vi.doMock("webagent-kit", () => ({ WebAgentClient: CapturingClient }));
    vi.doMock("webagent-kit/adapters/agent", () => fakes.adapterMod);
    const { attachWebAgentTools } = await import("../../src/tools/webagent.js");

    const registry = new ToolRegistry();
    const handle = await attachWebAgentTools(registry, {
      prewarm: true,
      restrictFetchToSearchResults: true,
    });
    expect(ensureReadySpy).toHaveBeenCalledTimes(1);
    expect(capturedOptions[0]).toMatchObject({ idleTimeoutSeconds: 0 });

    const hookEvents: Array<{ ok: boolean; error?: unknown }> = [];
    const { toolMap } = prepareTools(handle.tools);
    const batch = await executeToolCallsBatch({
      calls: [{ id: "e1", name: "web_fetch", arguments: { url: "https://blocked.example" } }],
      toolMap,
      userId: "u1",
      sessionId: "s1",
      round: 0,
      hooks: {
        onToolCall: (e) => hookEvents.push({ ok: e.ok, error: e.error }),
      },
    });
    expect(batch[0]?.error).toBe("blocked");
    expect(hookEvents[0]?.ok).toBe(false);
    expect(hookEvents[0]?.error).toBeInstanceOf(Error);

    await registry.close();
  });

  it("keeps core and index bundles free of webagent-kit imports", () => {
    const check = (rel: string) => {
      const fullPath = path.join(ROOT, rel);
      if (!fs.existsSync(fullPath)) return;
      const content = fs.readFileSync(fullPath, "utf8");
      expect(content, `${rel} should not reference webagent-kit`).not.toContain("webagent-kit");
    };
    check("dist/core.mjs");
    check("dist/core.js");
    check("dist/index.mjs");
    check("dist/index.js");
  });
});
