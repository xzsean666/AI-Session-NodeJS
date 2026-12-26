import { InvalidRequestError } from "../types/errors.js";
import type { ToolSpec } from "../types/session.js";
import type { Logger } from "../types/telemetry.js";
import { redactUrl } from "../provider/utils.js";
import { fromMcpClient, type McpAdapterOptions, type McpLikeClient } from "./mcp-adapter.js";
import { createHttpMcpClient, type HttpMcpClientOptions } from "./mcp-http-client.js";

export type ToolSource =
  | { kind: "custom"; id?: string }
  | { kind: "mcp"; id: string; url?: string };

export interface RegisteredToolInfo {
  name: string;
  description?: string;
  source: ToolSource;
}

export interface ToolFilter {
  /** Allowlist of exposed tool names to include. */
  include?: string[];
  /** Denylist of exposed tool names to exclude (applied after `include`). */
  exclude?: string[];
  /** Allowlist of source IDs (e.g. `"maps"`). */
  sources?: string[];
}

export interface McpRegistrationBase extends McpAdapterOptions {
  /** Logical identifier for this MCP server (enables clean replacement and `removeSource(id)`). */
  id?: string;
}

export interface McpClientRegistration extends McpRegistrationBase {
  /** Existing duck-typed MCP client (e.g. `@modelcontextprotocol/sdk` `Client`). */
  client: McpLikeClient;
  /** Optional cleanup hook called when this MCP source is removed or the registry is closed. */
  close?: () => Promise<void> | void;
}

export interface McpHttpRegistration extends McpRegistrationBase, HttpMcpClientOptions {
  client?: undefined;
}

export type McpRegistration = McpClientRegistration | McpHttpRegistration;

export type McpInitPolicy = "throw" | "warn";

export interface ToolRegistryOptions {
  logger?: Logger;
  tools?: ToolSpec[];
  mcp?: McpRegistration[];
  /**
   * Behavior when lazy declarative MCP initialization fails inside `ready()`.
   * - `"throw"` (default): fail fast so misconfigured URLs or API keys surface immediately.
   * - `"warn"`: log a warning, move failed server(s) to the failed list (inspectable via `getStats().failedMcp`
   *   and retryable via `retryFailedMcp()`), and keep healthy MCP servers and local tools working.
   */
  mcpInitPolicy?: McpInitPolicy;
}

export interface ToolRegistrationOptions {
  /** Optional cleanup hook invoked when this tool source is removed or the registry is closed. */
  close?: () => Promise<void> | void;
}

interface ToolEntry {
  spec: ToolSpec;
  source: ToolSource;
}

function isMcpClientRegistration(config: McpRegistration): config is McpClientRegistration {
  return "client" in config && config.client !== undefined;
}

function deriveMcpSourceId(config: McpRegistration, seq: number): string {
  if (config.id && config.id.trim()) {
    return config.id.trim();
  }
  if (!isMcpClientRegistration(config) && config.url) {
    try {
      const parsed = new URL(config.url);
      if (parsed.hostname) {
        const cleanPath = parsed.pathname.replace(/\/+$/, "");
        return cleanPath && cleanPath !== "/" ? `${parsed.hostname}${cleanPath}` : parsed.hostname;
      }
    } catch {
      // Fallback to generated id
    }
  }
  return `mcp_${seq}`;
}

/**
 * Runtime-agnostic registry for managing custom `ToolSpec` functions and external MCP servers.
 *
 * Attach local custom tools synchronously with `add()`/`addMany()`, or connect any remote
 * Streamable HTTP MCP server (`{ url, apiKey?, apiKeyHeader?, headers? }`) or existing MCP
 * client (`{ client }`) with `addMcp()`.
 */
export class ToolRegistry {
  private readonly entries = new Map<string, ToolEntry>();
  private readonly ownedClosers = new Map<string, () => Promise<void> | void>();
  private readonly pendingMcpQueue: McpRegistration[] = [];
  private readonly failedMcpConfigs: McpRegistration[] = [];
  private readonly logger?: Logger;
  private readonly mcpInitPolicy: McpInitPolicy;
  private mcpSeq = 0;
  private closerSeq = 0;
  private closeEpoch = 0;
  private inFlightMcpCount = 0;
  private readyPromise?: Promise<void>;

  constructor(options?: ToolRegistryOptions) {
    this.logger = options?.logger;
    this.mcpInitPolicy = options?.mcpInitPolicy ?? "throw";
    if (options?.tools && options.tools.length > 0) {
      this.addMany(options.tools);
    }
    if (options?.mcp && options.mcp.length > 0) {
      for (const cfg of options.mcp) {
        this.queueMcp(cfg);
      }
    }
  }

  /** Number of currently registered tools. */
  get size(): number {
    return this.entries.size;
  }

  /** True when declarative MCP servers are queued and not yet connected. */
  get hasPendingMcp(): boolean {
    return this.pendingMcpQueue.length > 0 || this.readyPromise !== undefined;
  }

  /**
   * Register (or replace) a single custom tool.
   */
  add(tool: ToolSpec, sourceId?: string): this {
    if (!tool || typeof tool.name !== "string" || !tool.name.trim()) {
      throw new InvalidRequestError("Tool must have a non-empty name");
    }
    const name = tool.name.trim();
    const spec: ToolSpec = name === tool.name ? tool : { ...tool, name };
    this.entries.set(name, {
      spec,
      source: sourceId ? { kind: "custom", id: sourceId } : { kind: "custom" },
    });
    return this;
  }

  /**
   * Register (or replace) multiple custom tools, optionally binding a cleanup hook
   * invoked on `removeSource(sourceId)`, `close()`, or `clear()`.
   */
  addMany(tools: ToolSpec[], sourceId?: string, options?: ToolRegistrationOptions): this {
    for (const tool of tools) {
      this.add(tool, sourceId);
    }
    if (options?.close) {
      const key = sourceId?.trim() || `custom_closer_${++this.closerSeq}`;
      const previousCloser = this.ownedClosers.get(key);
      if (previousCloser && previousCloser !== options.close) {
        Promise.resolve(previousCloser()).catch((err) => {
          this.logger?.warn?.("Failed to close previous tool source", {
            sourceId: key,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      this.ownedClosers.set(key, options.close);
    }
    return this;
  }

  /**
   * Queue an MCP server config for lazy connection on the next `ready()` call
   * (used by synchronous `new AIClient({ mcp: [...] })`).
   */
  queueMcp(config: McpRegistration): this {
    this.pendingMcpQueue.push(config);
    return this;
  }

  /**
   * Connect to an MCP server (remote Streamable HTTP `{ url, apiKey, ... }` or an existing
   * `McpLikeClient`), discover its tools, and register them under the server's `id`.
   * Re-registering the same `id` atomically swaps its tools only after discovery succeeds.
   */
  async addMcp(config: McpRegistration): Promise<RegisteredToolInfo[]> {
    const startEpoch = this.closeEpoch;
    const sourceId = deriveMcpSourceId(config, ++this.mcpSeq);
    let client: McpLikeClient;
    let closer: (() => Promise<void> | void) | undefined;
    let ownsClient = false;
    let sourceUrl: string | undefined;

    if (isMcpClientRegistration(config)) {
      client = config.client;
      closer = config.close;
    } else {
      const httpClient = createHttpMcpClient(config);
      client = httpClient;
      closer = () => httpClient.close();
      ownsClient = true;
      sourceUrl = redactUrl(httpClient.url);
    }

    let discovered: ToolSpec[];
    try {
      discovered = await fromMcpClient(client, {
        include: config.include,
        exclude: config.exclude,
        prefix: config.prefix,
        timeoutMs: config.timeoutMs,
        transformResult: config.transformResult,
        knowledgeCache: config.knowledgeCache,
        sourceId,
      });
    } catch (err) {
      if (ownsClient && closer) {
        await Promise.resolve(closer()).catch(() => {});
      }
      throw err;
    }

    // If close() or clear() ran while discovery was in flight, do not register stale tools/closers
    if (this.closeEpoch !== startEpoch) {
      if (ownsClient && closer) {
        await Promise.resolve(closer()).catch(() => {});
      }
      return [];
    }

    // Swap out previous entries & close old client only after new discovery succeeds
    await this.removeSource(sourceId);

    const source: ToolSource = sourceUrl
      ? { kind: "mcp", id: sourceId, url: sourceUrl }
      : { kind: "mcp", id: sourceId };

    if (closer) {
      this.ownedClosers.set(sourceId, closer);
    }

    const overwrittenSources = new Set<string>();
    const registered: RegisteredToolInfo[] = [];
    for (const spec of discovered) {
      const existing = this.entries.get(spec.name);
      if (existing && existing.source.id !== sourceId) {
        if (existing.source.id) {
          overwrittenSources.add(existing.source.id);
        }
        this.logger?.warn?.("MCP tool name overwrote an existing tool from a different source; consider setting `prefix`", {
          toolName: spec.name,
          previousSourceId: existing.source.id ?? existing.source.kind,
          newSourceId: sourceId,
        });
      }
      this.entries.set(spec.name, { spec, source });
      registered.push({
        name: spec.name,
        description: spec.description,
        source,
      });
    }

    // Close any previous MCP source whose last remaining tool was completely overwritten
    for (const prevId of overwrittenSources) {
      const stillReferenced = Array.from(this.entries.values()).some(
        (entry) => entry.source.id === prevId
      );
      if (!stillReferenced && this.ownedClosers.has(prevId)) {
        await this.removeSource(prevId);
      }
    }

    return registered;
  }

  /**
   * Ensures all queued declarative MCP servers (e.g. from `new AIClient({ mcp: [...] })`)
   * have been connected and their tools discovered. Safe to call concurrently.
   */
  async ready(): Promise<void> {
    if (this.readyPromise) {
      return this.readyPromise;
    }
    if (this.pendingMcpQueue.length === 0) {
      return;
    }

    const batch = this.pendingMcpQueue.splice(0, this.pendingMcpQueue.length);
    this.inFlightMcpCount = batch.length;
    this.readyPromise = (async () => {
      const failed: McpRegistration[] = [];
      let firstError: unknown;
      for (const cfg of batch) {
        try {
          await this.addMcp(cfg);
        } catch (err) {
          failed.push(cfg);
          if (firstError === undefined) {
            firstError = err;
          }
          if (this.mcpInitPolicy === "warn") {
            this.logger?.warn?.("Failed to initialize MCP tool source; continuing without it", {
              sourceId: cfg.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        } finally {
          this.inFlightMcpCount = Math.max(0, this.inFlightMcpCount - 1);
        }
      }
      if (failed.length > 0) {
        if (this.mcpInitPolicy === "warn") {
          // Record separately so subsequent chat turns do not stall retrying on every turn
          this.failedMcpConfigs.push(...failed);
          return;
        }
        // In "throw" mode, re-queue failed configs so a subsequent retry can recover
        this.pendingMcpQueue.unshift(...failed);
        throw firstError;
      }
    })();

    try {
      await this.readyPromise;
    } finally {
      this.inFlightMcpCount = 0;
      this.readyPromise = undefined;
    }
  }

  /**
   * Re-queues and retries any MCP servers that previously failed under `mcpInitPolicy: "warn"`.
   */
  async retryFailedMcp(): Promise<void> {
    if (this.failedMcpConfigs.length === 0) {
      return;
    }
    const toRetry = this.failedMcpConfigs.splice(0, this.failedMcpConfigs.length);
    this.pendingMcpQueue.push(...toRetry);
    await this.ready();
  }

  /** Check whether a tool with the given exposed name is registered. */
  has(name: string): boolean {
    return this.entries.has(name);
  }

  /** Look up a single registered `ToolSpec` by exposed name. */
  get(name: string): ToolSpec | undefined {
    return this.entries.get(name)?.spec;
  }

  /** Remove a single tool by exposed name. */
  remove(name: string): boolean {
    return this.entries.delete(name);
  }

  /**
   * Remove all tools registered under the given source `id` and close its owned MCP client, if any.
   */
  async removeSource(sourceId: string): Promise<number> {
    let removed = 0;
    for (const [name, entry] of this.entries.entries()) {
      if (entry.source.id === sourceId) {
        this.entries.delete(name);
        removed++;
      }
    }
    const closer = this.ownedClosers.get(sourceId);
    if (closer) {
      this.ownedClosers.delete(sourceId);
      try {
        await closer();
      } catch (err) {
        this.logger?.warn?.("Failed to close MCP tool source", {
          sourceId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return removed;
  }

  /** Return metadata for all registered tools. */
  list(): RegisteredToolInfo[] {
    return Array.from(this.entries.values()).map((entry) => ({
      name: entry.spec.name,
      description: entry.spec.description,
      source: entry.source,
    }));
  }

  /** Return distinct source IDs currently registered (excluding untagged custom tools). */
  getSourceIds(): string[] {
    const ids = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.source.id) ids.add(entry.source.id);
    }
    return Array.from(ids);
  }

  /** Return a summary snapshot suitable for health diagnostics. */
  getStats(): { count: number; sources: string[]; pendingMcp: number; failedMcp: number } {
    return {
      count: this.entries.size,
      sources: this.getSourceIds(),
      pendingMcp: this.pendingMcpQueue.length + this.inFlightMcpCount,
      failedMcp: this.failedMcpConfigs.length,
    };
  }

  /**
   * Return a snapshot array of registered `ToolSpec[]`, optionally filtered by name or source ID.
   */
  getTools(filter?: ToolFilter): ToolSpec[] {
    const includeSet = filter?.include ? new Set(filter.include) : undefined;
    const excludeSet = filter?.exclude ? new Set(filter.exclude) : undefined;
    const sourceSet = filter?.sources ? new Set(filter.sources) : undefined;

    const result: ToolSpec[] = [];
    for (const [name, entry] of this.entries.entries()) {
      if (includeSet && !includeSet.has(name)) continue;
      if (excludeSet && excludeSet.has(name)) continue;
      if (sourceSet && (!entry.source.id || !sourceSet.has(entry.source.id))) continue;
      result.push(entry.spec);
    }
    return result;
  }

  /** Close all owned MCP client connections without removing custom tools. */
  async close(): Promise<void> {
    this.closeEpoch++;
    const closers = Array.from(this.ownedClosers.entries());
    this.ownedClosers.clear();
    await Promise.all(
      closers.map(async ([sourceId, closer]) => {
        try {
          await closer();
        } catch (err) {
          this.logger?.warn?.("Failed to close MCP tool source", {
            sourceId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })
    );
  }

  /** Remove all registered tools, discard pending/failed MCP configs, and close all owned MCP clients. */
  async clear(): Promise<void> {
    this.entries.clear();
    this.pendingMcpQueue.length = 0;
    this.failedMcpConfigs.length = 0;
    await this.close();
  }
}

/**
 * Merges base tools with override tools, deduplicating by `name` (later entries win).
 */
export function mergeToolSpecs(...groups: Array<ToolSpec[] | undefined>): ToolSpec[] | undefined {
  const merged = new Map<string, ToolSpec>();
  for (const group of groups) {
    if (!group) continue;
    for (const tool of group) {
      merged.set(tool.name, tool);
    }
  }
  return merged.size > 0 ? Array.from(merged.values()) : undefined;
}
