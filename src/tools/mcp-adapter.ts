import type {
  McpKnowledgeCacheOptions,
  ToolKnowledgeCacheOptions,
} from "../types/external-cache.js";
import type { ToolSpec } from "../types/session.js";

const TOOL_SOURCE_META_MARKER = Symbol.for("ai-session.toolSourceMeta");

/**
 * Minimal duck-typed representation of an MCP tool returned by `client.listTools()`.
 */
export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/**
 * Minimal duck-typed representation of an MCP `callTool()` response.
 */
export interface McpToolCallResult {
  content?: Array<{ type?: string; text?: string; [key: string]: unknown }>;
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

/**
 * Zero-dependency duck-typed MCP client interface compatible with `@modelcontextprotocol/sdk`
 * `Client` instances or any custom RPC wrapper.
 */
export interface McpLikeClient {
  listTools(): Promise<{ tools: McpToolDefinition[] }>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    options?: { signal?: AbortSignal }
  ): Promise<McpToolCallResult>;
}

export interface McpAdapterOptions {
  /** Allowlist of original MCP tool names to expose. */
  include?: string[];
  /** Denylist of original MCP tool names to exclude (applied after `include`). */
  exclude?: string[];
  /** Optional prefix prepended to exposed tool names (e.g. `"github_"`). */
  prefix?: string;
  /** Optional per-call timeout in milliseconds. */
  timeoutMs?: number;
  /** Optional custom formatter converting the raw MCP call result into tool output. */
  transformResult?: (result: McpToolCallResult, toolName: string) => unknown;
  /**
   * Opt-in public caching policy for MCP tools.
   * Pass `true` / `ToolKnowledgeCacheOptions` as a server-wide default, or
   * `{ default?, perTool? }` to exclude realtime/mutating tools individually.
   */
  knowledgeCache?: boolean | ToolKnowledgeCacheOptions | McpKnowledgeCacheOptions;
  /** Optional logical MCP server id used for cache source provenance (e.g. `mcp:<id>:<tool>`). */
  sourceId?: string;
}

function resolveMcpToolKnowledgeCache(
  config: McpAdapterOptions["knowledgeCache"],
  originalToolName: string
): boolean | ToolKnowledgeCacheOptions | undefined {
  if (config === undefined || config === false) return undefined;
  if (config === true) return true;
  if (
    typeof config === "object" &&
    ("default" in config || "perTool" in config) &&
    !("ttlMs" in config) &&
    !("volatility" in config) &&
    !("softTtlMs" in config)
  ) {
    const mapCfg = config as McpKnowledgeCacheOptions;
    if (mapCfg.perTool && originalToolName in mapCfg.perTool) {
      const override = mapCfg.perTool[originalToolName];
      return override === false ? undefined : override;
    }
    return mapCfg.default === false ? undefined : mapCfg.default;
  }
  return config as ToolKnowledgeCacheOptions;
}

function defaultExtractMcpResult(result: McpToolCallResult): unknown {
  if (result.structuredContent !== undefined) {
    return result.isError ? { error: result.structuredContent } : result.structuredContent;
  }
  if (Array.isArray(result.content) && result.content.length > 0) {
    const textParts = result.content
      .filter((p) => p && typeof p === "object" && typeof p.text === "string")
      .map((p) => p.text as string);
    if (textParts.length === result.content.length) {
      const joined = textParts.join("\n");
      return result.isError ? { error: joined } : joined;
    }
    return result.isError ? { error: result.content } : result.content;
  }
  return result.isError ? { error: result } : result;
}

function callWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined,
  toolName: string,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException("Tool execution aborted", "AbortError")
    );
  }
  if (!timeoutMs && !signal) {
    return promise;
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal?.reason ?? new DOMException("Tool execution aborted", "AbortError"));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`MCP tool "${toolName}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

/**
 * Adapts any duck-typed MCP client (`listTools` + `callTool`) into SDK `ToolSpec[]`
 * with zero dependency on `@modelcontextprotocol/sdk`.
 */
export async function fromMcpClient(
  client: McpLikeClient,
  options?: McpAdapterOptions
): Promise<ToolSpec[]> {
  const { tools } = await client.listTools();
  const includeSet = options?.include ? new Set(options.include) : undefined;
  const excludeSet = options?.exclude ? new Set(options.exclude) : undefined;
  const prefix = options?.prefix ?? "";
  const transform = options?.transformResult ?? defaultExtractMcpResult;

  const specs: ToolSpec[] = [];
  for (const tool of tools) {
    if (!tool?.name) continue;
    if (includeSet && !includeSet.has(tool.name)) continue;
    if (excludeSet && excludeSet.has(tool.name)) continue;

    const originalName = tool.name;
    const exposedName = `${prefix}${originalName}`;
    const resolvedCache = resolveMcpToolKnowledgeCache(options?.knowledgeCache, originalName);
    const sourceName = options?.sourceId
      ? `mcp:${options.sourceId}:${originalName}`
      : `mcp:${originalName}`;

    const spec: ToolSpec = {
      name: exposedName,
      description: tool.description,
      parameters: tool.inputSchema,
      ...(resolvedCache !== undefined ? { knowledgeCache: resolvedCache } : {}),
      execute: async (args, context) => {
        const callPromise = context.signal
          ? client.callTool({ name: originalName, arguments: args }, { signal: context.signal })
          : client.callTool({ name: originalName, arguments: args });
        const result = await callWithTimeout(
          callPromise,
          options?.timeoutMs,
          originalName,
          context.signal
        );
        return transform(result, originalName);
      },
    };
    Object.defineProperty(spec, TOOL_SOURCE_META_MARKER, {
      value: { kind: "mcp", sourceName },
      enumerable: false,
      configurable: true,
      writable: true,
    });
    specs.push(spec);
  }

  return specs;
}
