import {
  registerToolCacheHitHook,
  tagToolSourceMeta,
} from "../knowledge/external-cache-service.js";
import { InvalidRequestError } from "../types/errors.js";
import type {
  ExternalCacheSourceRef,
  ToolKnowledgeCacheOptions,
} from "../types/external-cache.js";
import type { ToolSpec } from "../types/session.js";
import type { ToolRegistry } from "./tool-registry.js";

const DEFAULT_SOURCE_ID = "webagent-kit";
const DEFAULT_MAX_SEEN_URLS = 2_000;
const DEFAULT_ENRICH_TOP_RESULTS = 2;
const DEFAULT_ENRICH_MAX_CHARS = 2_000;
const WEBAGENT_INSTALL_HINT =
  'Optional dependency "webagent-kit" is not installed. Install it with:\n' +
  "  pnpm add git+https://github.com/xzsean666/webagent-kit.git#<commit-hash>\n" +
  "On pnpm v10+/v12, also allow its resolved codeload tarball in pnpm-workspace.yaml allowBuilds.";

/**
 * Minimal structural interface matching `webagent-kit` `WebAgentClient`
 * (kept local so consumers without `webagent-kit` still pass `tsc --noEmit`).
 */
export interface WebAgentClientLike {
  search(input: Record<string, unknown>): Promise<unknown>;
  fetch?(input: Record<string, unknown>): Promise<unknown>;
  ensureReady?(options?: { signal?: AbortSignal }): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * Subset of `webagent-kit` `WebAgentClientOptions` (open-ended for forward compatibility).
 */
export interface WebAgentClientConfigLike {
  mode?: "local" | "remote";
  baseUrl?: string;
  host?: string;
  port?: number;
  profile?: "standard" | "full" | "clean";
  configPath?: string;
  binaryPath?: string;
  cacheDir?: string;
  autoDownload?: boolean;
  downloadBaseUrl?: string;
  idleTimeoutSeconds?: number;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  defaultTimeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  logger?: {
    debug?(message: string, meta?: Record<string, unknown>): void;
    info?(message: string, meta?: Record<string, unknown>): void;
    warn?(message: string, meta?: Record<string, unknown>): void;
    error?(message: string, meta?: Record<string, unknown>): void;
  };
  headers?: Record<string, string>;
  maxResponseBytes?: number;
  [key: string]: unknown;
}

export interface WebAgentSearchToolOptionsLike {
  name?: string;
  description?: string;
  defaultMaxResults?: number;
  maxAllowedResults?: number;
  maxSnippetChars?: number;
  throwOnError?: boolean;
  defaultLanguage?: string;
  defaultIncludeDomains?: string[];
  defaultExcludeDomains?: string[];
  defaultMode?: "hybrid" | "local_first" | "local_only" | "external_only";
  defaultTimeoutMs?: number;
  defaultEngines?: string[];
  defaultCategories?: string[];
  enrichTopResults?: number;
  enrichMaxChars?: number;
  onResultUrls?: (urls: string[]) => void;
  [key: string]: unknown;
}

export interface WebAgentFetchToolOptionsLike {
  name?: string;
  description?: string;
  maxContentChars?: number;
  maxAllowedChars?: number;
  allowedUrls?: ReadonlySet<string>;
  urlValidator?: (url: string) => boolean;
  defaultTimeoutMs?: number;
  throwOnError?: boolean;
  [key: string]: unknown;
}

export interface WebAgentToolsOptions {
  /** Reuse an existing `WebAgentClient` (caller retains ownership; `attachWebAgentTools` will not close it). */
  client?: WebAgentClientLike;
  /** Options passed to `new WebAgentClient(...)` when `client` is omitted. */
  clientOptions?: WebAgentClientConfigLike;
  /** Logical source ID registered in `ToolRegistry` (default: `"webagent-kit"`). */
  sourceId?: string;
  /** Include `web_fetch` when the client supports `fetch()` (default: `true`). */
  includeFetch?: boolean;
  /**
   * Restrict `web_fetch` to URLs returned by `web_search` in this toolset (bounded LRU/FIFO set).
   * Automatically hydrated on exact `knowledgeCache` hits as well.
   */
  restrictFetchToSearchResults?: boolean;
  /** Max URLs retained when `restrictFetchToSearchResults` is enabled (default: `2000`). */
  maxSeenUrls?: number;
  /** Options forwarded to `webagent-kit`'s `createWebSearchTool`. */
  searchToolOptions?: WebAgentSearchToolOptionsLike;
  /** Options forwarded to `webagent-kit`'s `createWebFetchTool`. */
  fetchToolOptions?: WebAgentFetchToolOptionsLike;
  /**
   * Eagerly start and wait for the local RustXNG process during setup so the first user
   * request has zero cold-start latency. Default: `false` (starts lazily on first call).
   */
  prewarm?: boolean;
  /**
   * Opt-in public external knowledge cache policy (`ai_ext_cache_*`) applied to both tools.
   * Automatically enforces `ok === true` so failed searches/fetches are never cached and extracts
   * structured `summary` + `sources` provenance. Pass `{ search, fetch }` for per-tool control.
   */
  knowledgeCache?:
    | boolean
    | ToolKnowledgeCacheOptions
    | {
        search?: boolean | ToolKnowledgeCacheOptions;
        fetch?: boolean | ToolKnowledgeCacheOptions;
      };
}

export interface WebAgentToolsHandle {
  client: WebAgentClientLike;
  ownsClient: boolean;
  sourceId: string;
  searchTool: ToolSpec;
  fetchTool?: ToolSpec;
  tools: ToolSpec[];
  seenUrls: Set<string>;
  recordUrls(urls: Iterable<string>): void;
  /** Eagerly warms up the local RustXNG runtime (no-op if client lacks `ensureReady`). */
  warmup(options?: { signal?: AbortSignal }): Promise<void>;
  /** Closes the owned `WebAgentClient` (idempotent; no-op when `client` was externally provided). */
  close(): Promise<void>;
}

export type WebAgentRegistryTarget = ToolRegistry | { tools: ToolRegistry };

interface WebAgentMainModule {
  WebAgentClient?: new (options?: WebAgentClientConfigLike) => WebAgentClientLike;
}

interface WebAgentAdapterModule {
  createWebAgentToolset?: (
    client: WebAgentClientLike,
    options?: Record<string, unknown>
  ) => {
    searchTool: ToolSpec;
    fetchTool?: ToolSpec;
    tools: ToolSpec[];
    seenUrls: Set<string>;
    recordUrls(urls: Iterable<string>): void;
  };
  createWebSearchTool: (
    client: WebAgentClientLike,
    options?: WebAgentSearchToolOptionsLike
  ) => ToolSpec;
  createWebFetchTool?: (
    client: { fetch(input: Record<string, unknown>): Promise<unknown> },
    options?: WebAgentFetchToolOptionsLike
  ) => ToolSpec;
}

function isModuleNotFoundError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

async function importOptional<T>(specifier: string): Promise<T> {
  try {
    return (await import(specifier)) as T;
  } catch (err) {
    if (isModuleNotFoundError(err)) {
      throw new InvalidRequestError(WEBAGENT_INSTALL_HINT, { cause: err });
    }
    throw err;
  }
}

function recordBoundedUrls(
  seenUrls: Set<string>,
  urls: Iterable<string>,
  maxSeenUrls: number
): void {
  for (const rawUrl of urls) {
    if (typeof rawUrl !== "string" || !rawUrl) continue;
    if (seenUrls.has(rawUrl)) {
      seenUrls.delete(rawUrl);
    }
    seenUrls.add(rawUrl);
    while (seenUrls.size > maxSeenUrls) {
      const oldest = seenUrls.values().next().value;
      if (oldest === undefined) break;
      seenUrls.delete(oldest);
    }
  }
}

function isOkWebAgentResult(raw: unknown): boolean {
  return Boolean(
    raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      (raw as { ok?: unknown }).ok === true
  );
}

function extractSearchSummary(raw: unknown): {
  summary: string;
  facts: string[];
  sources: ExternalCacheSourceRef[];
} {
  if (!raw || typeof raw !== "object") {
    return { summary: "", facts: [], sources: [] };
  }
  const data = raw as {
    query?: unknown;
    results?: Array<{
      title?: unknown;
      url?: unknown;
      snippet?: unknown;
      content?: unknown;
    }>;
  };
  const items = Array.isArray(data.results) ? data.results : [];
  const sources: ExternalCacheSourceRef[] = [];
  const lines: string[] = [];

  for (const item of items.slice(0, 8)) {
    const title = typeof item?.title === "string" ? item.title.trim() : "";
    const url = typeof item?.url === "string" ? item.url.trim() : "";
    const snippet =
      typeof item?.snippet === "string" && item.snippet.trim()
        ? item.snippet.trim()
        : typeof item?.content === "string"
          ? item.content.trim()
          : "";
    if (url) {
      sources.push(title ? { url, title } : { url });
    }
    const label = title || url;
    if (label && snippet) {
      lines.push(`${label}: ${snippet.slice(0, 220)}`);
    } else if (label) {
      lines.push(label);
    }
  }

  const queryPrefix = typeof data.query === "string" && data.query.trim() ? `[${data.query.trim()}] ` : "";
  return {
    summary: `${queryPrefix}${lines.join(" | ")}`.slice(0, 800),
    facts: [],
    sources,
  };
}

function extractFetchSummary(raw: unknown): {
  summary: string;
  facts: string[];
  sources: ExternalCacheSourceRef[];
} {
  if (!raw || typeof raw !== "object") {
    return { summary: "", facts: [], sources: [] };
  }
  const data = raw as {
    url?: unknown;
    title?: unknown;
    description?: unknown;
    markdown?: unknown;
  };
  const url = typeof data.url === "string" ? data.url.trim() : "";
  const title = typeof data.title === "string" ? data.title.trim() : "";
  const description = typeof data.description === "string" ? data.description.trim() : "";
  const markdown = typeof data.markdown === "string" ? data.markdown.replace(/\s+/g, " ").trim() : "";
  const body = description || markdown;
  const summary = [title, body.slice(0, 600)].filter(Boolean).join(" — ").slice(0, 800);
  const sources: ExternalCacheSourceRef[] = url ? [title ? { url, title } : { url }] : [];
  return { summary, facts: [], sources };
}

function splitKnowledgeCacheOptions(
  config: WebAgentToolsOptions["knowledgeCache"]
): {
  search?: boolean | ToolKnowledgeCacheOptions;
  fetch?: boolean | ToolKnowledgeCacheOptions;
} {
  if (!config) return {};
  if (config === true) return { search: true, fetch: true };
  if (
    typeof config === "object" &&
    ("search" in config || "fetch" in config) &&
    !("ttlMs" in config) &&
    !("volatility" in config) &&
    !("softTtlMs" in config) &&
    !("shouldCache" in config) &&
    !("extractSummary" in config)
  ) {
    return config as {
      search?: boolean | ToolKnowledgeCacheOptions;
      fetch?: boolean | ToolKnowledgeCacheOptions;
    };
  }
  const shared = config as ToolKnowledgeCacheOptions;
  return { search: shared, fetch: shared };
}

function buildSafeKnowledgeCache(
  raw: boolean | ToolKnowledgeCacheOptions | undefined,
  kind: "search" | "fetch"
): ToolKnowledgeCacheOptions | undefined {
  if (!raw) return undefined;
  const base: ToolKnowledgeCacheOptions = raw === true ? { enabled: true } : { ...raw };
  if (base.enabled === false) return undefined;

  const callerShouldCache = base.shouldCache;
  base.enabled = true;
  base.shouldCache = (result, args) => {
    if (!isOkWebAgentResult(result)) return false;
    return callerShouldCache ? callerShouldCache(result, args) : true;
  };
  if (!base.extractSummary) {
    base.extractSummary = (result) =>
      kind === "search" ? extractSearchSummary(result) : extractFetchSummary(result);
  }
  return base;
}

function extractResultUrlsFromSerialized(serialized: string): string[] {
  const trimmed = serialized.trim();
  if (!trimmed.startsWith("{")) return [];
  try {
    const parsed = JSON.parse(trimmed) as {
      ok?: unknown;
      results?: Array<{ url?: unknown }>;
    };
    if (parsed?.ok !== true || !Array.isArray(parsed.results)) return [];
    const urls: string[] = [];
    for (const item of parsed.results) {
      if (typeof item?.url === "string" && item.url) {
        urls.push(item.url);
      }
    }
    return urls;
  } catch {
    return [];
  }
}

function buildFallbackToolset(
  adapter: WebAgentAdapterModule,
  client: WebAgentClientLike,
  options: {
    includeFetch: boolean;
    restrictFetchToSearchResults: boolean;
    maxSeenUrls: number;
    searchToolOptions?: WebAgentSearchToolOptionsLike;
    fetchToolOptions?: WebAgentFetchToolOptionsLike;
  }
) {
  const seenUrls = new Set<string>();
  const recordUrls = (urls: Iterable<string>) => {
    recordBoundedUrls(seenUrls, urls, options.maxSeenUrls);
  };
  const callerOnResultUrls = options.searchToolOptions?.onResultUrls;
  const searchTool = adapter.createWebSearchTool(client, {
    ...options.searchToolOptions,
    onResultUrls: (urls) => {
      recordUrls(urls);
      callerOnResultUrls?.(urls);
    },
  });

  let fetchTool: ToolSpec | undefined;
  if (
    options.includeFetch &&
    typeof client.fetch === "function" &&
    typeof adapter.createWebFetchTool === "function"
  ) {
    const callerAllowedUrls = options.fetchToolOptions?.allowedUrls;
    const callerUrlValidator = options.fetchToolOptions?.urlValidator;
    fetchTool = adapter.createWebFetchTool(
      { fetch: (input) => client.fetch!(input) },
      {
        ...options.fetchToolOptions,
        ...(options.restrictFetchToSearchResults
          ? {
              allowedUrls: seenUrls,
              ...(callerAllowedUrls || callerUrlValidator
                ? {
                    urlValidator: (url: string) => {
                      if (callerAllowedUrls && !callerAllowedUrls.has(url)) {
                        return false;
                      }
                      return callerUrlValidator ? callerUrlValidator(url) : true;
                    },
                  }
                : {}),
            }
          : {}),
      }
    );
  }

  return {
    searchTool,
    fetchTool,
    tools: fetchTool ? [searchTool, fetchTool] : [searchTool],
    seenUrls,
    recordUrls,
  };
}

/**
 * Lazily loads optional `webagent-kit` and builds zero-MCP in-process `ToolSpec[]`
 * (`web_search` + optional `web_fetch`) compatible with `ai-session`.
 *
 * Node.js only — never import this subpath into Edge / Cloudflare Workers bundles.
 * Remember to disable the model's built-in `web_search` (e.g. OpenAI Responses API)
 * so it routes through `webagent-kit` deterministically.
 */
export async function createWebAgentTools(
  options: WebAgentToolsOptions = {}
): Promise<WebAgentToolsHandle> {
  const sourceId = options.sourceId?.trim() || DEFAULT_SOURCE_ID;
  const includeFetch = options.includeFetch ?? true;
  const restrictFetchToSearchResults = Boolean(options.restrictFetchToSearchResults);
  const maxSeenUrls = Math.max(1, Math.floor(options.maxSeenUrls ?? DEFAULT_MAX_SEEN_URLS));

  let client: WebAgentClientLike;
  let ownsClient = false;
  let adapter: WebAgentAdapterModule;

  if (options.client) {
    client = options.client;
    adapter = await importOptional<WebAgentAdapterModule>("webagent-kit/adapters/agent");
  } else {
    const [mainMod, adapterMod] = await Promise.all([
      importOptional<WebAgentMainModule>("webagent-kit"),
      importOptional<WebAgentAdapterModule>("webagent-kit/adapters/agent"),
    ]);
    if (typeof mainMod.WebAgentClient !== "function") {
      throw new InvalidRequestError(
        'Installed "webagent-kit" package does not export WebAgentClient.'
      );
    }
    // Keep the local RustXNG runtime permanently warm by default in long-running Node apps
    // (avoids mid-day cold starts; override explicitly with idleTimeoutSeconds > 0 if desired).
    const resolvedClientOptions: WebAgentClientConfigLike = {
      idleTimeoutSeconds: 0,
      ...options.clientOptions,
    };
    client = new mainMod.WebAgentClient(resolvedClientOptions);
    ownsClient = true;
    adapter = adapterMod;
  }

  const resolvedSearchToolOptions: WebAgentSearchToolOptionsLike = {
    enrichTopResults:
      options.searchToolOptions?.enrichTopResults ?? (includeFetch ? DEFAULT_ENRICH_TOP_RESULTS : 0),
    enrichMaxChars: options.searchToolOptions?.enrichMaxChars ?? DEFAULT_ENRICH_MAX_CHARS,
    ...options.searchToolOptions,
  };

  const toolset =
    "createWebAgentToolset" in adapter && typeof adapter.createWebAgentToolset === "function"
      ? adapter.createWebAgentToolset(client, {
          includeFetch,
          restrictFetchToSearchResults,
          maxSeenUrls,
          toolOptions: resolvedSearchToolOptions,
          fetchToolOptions: options.fetchToolOptions,
        })
      : buildFallbackToolset(adapter, client, {
          includeFetch,
          restrictFetchToSearchResults,
          maxSeenUrls,
          searchToolOptions: resolvedSearchToolOptions,
          fetchToolOptions: options.fetchToolOptions,
        });

  const splitCache = splitKnowledgeCacheOptions(options.knowledgeCache);
  const searchCache = buildSafeKnowledgeCache(splitCache.search, "search");
  const fetchCache = buildSafeKnowledgeCache(splitCache.fetch, "fetch");

  const searchTool: ToolSpec = {
    ...toolset.searchTool,
    ...(searchCache ? { knowledgeCache: searchCache } : {}),
  };
  tagToolSourceMeta(searchTool, { kind: "tool", sourceName: `webagent:${searchTool.name}` });

  if (searchCache && restrictFetchToSearchResults) {
    registerToolCacheHitHook(searchTool, (serialized) => {
      const urls = extractResultUrlsFromSerialized(serialized);
      if (urls.length > 0) {
        toolset.recordUrls(urls);
      }
    });
  }

  let fetchTool: ToolSpec | undefined;
  if (toolset.fetchTool) {
    fetchTool = {
      ...toolset.fetchTool,
      ...(fetchCache ? { knowledgeCache: fetchCache } : {}),
    };
    tagToolSourceMeta(fetchTool, { kind: "tool", sourceName: `webagent:${fetchTool.name}` });
  }

  const tools = fetchTool ? [searchTool, fetchTool] : [searchTool];

  const warmup = async (warmupOptions?: { signal?: AbortSignal }): Promise<void> => {
    if (typeof client.ensureReady === "function") {
      await client.ensureReady(warmupOptions);
    }
  };

  if (options.prewarm) {
    await warmup();
  }

  let closePromise: Promise<void> | undefined;
  const close = async (): Promise<void> => {
    if (!ownsClient) return;
    if (!closePromise) {
      closePromise = Promise.resolve(client.close()).then(() => undefined);
    }
    return closePromise;
  };

  return {
    client,
    ownsClient,
    sourceId,
    searchTool,
    ...(fetchTool ? { fetchTool } : {}),
    tools,
    seenUrls: toolset.seenUrls,
    recordUrls: toolset.recordUrls,
    warmup,
    close,
  };
}

/**
 * Convenience helper that loads `webagent-kit` tools and registers them on an `AIClient`
 * or `ToolRegistry`. When `attachWebAgentTools` creates the `WebAgentClient` itself,
 * it binds `close()` so `client.closeAsync()` / `registry.removeSource(sourceId)` shuts
 * down the local `rustxng` subprocess cleanly.
 */
export async function attachWebAgentTools(
  target: WebAgentRegistryTarget,
  options: WebAgentToolsOptions = {}
): Promise<WebAgentToolsHandle> {
  const registry =
    "tools" in target &&
    typeof target.tools === "object" &&
    target.tools !== null &&
    "addMany" in target.tools
      ? target.tools
      : (target as ToolRegistry);
  const handle = await createWebAgentTools(options);
  registry.addMany(
    handle.tools,
    handle.sourceId,
    handle.ownsClient ? { close: () => handle.close() } : undefined
  );
  return handle;
}
