import { InvalidRequestError } from "../types/errors.js";
import { redactUrl } from "../provider/utils.js";
import type {
  McpLikeClient,
  McpToolCallResult,
  McpToolDefinition,
} from "./mcp-adapter.js";

/** Default MCP protocol version advertised during `initialize`. */
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_LIST_TOOLS_PAGES = 20;

export interface HttpMcpClientOptions {
  /** Remote MCP Streamable HTTP endpoint URL. */
  url: string;
  /**
   * Optional API key shorthand.
   * Sent via `Authorization: Bearer <apiKey>` by default, or as the raw value of `apiKeyHeader`
   * when a custom header (e.g. `"X-Goog-Api-Key"`) is specified.
   */
  apiKey?: string;
  /** Header name used with `apiKey` (default: `"Authorization"` with `Bearer ` prefix). */
  apiKeyHeader?: string;
  /** Additional HTTP headers merged into every MCP request. */
  headers?: Record<string, string>;
  /** Per-request timeout in milliseconds (default: `30000`). */
  timeoutMs?: number;
  /** MCP protocol version string sent during handshake (default: `"2025-03-26"`). */
  protocolVersion?: string;
  /** Client metadata sent during `initialize`. */
  clientInfo?: { name: string; version: string };
  /** Custom `fetch` implementation (useful for testing or Edge proxies). */
  fetch?: typeof globalThis.fetch;
  /** Skip the `initialize` handshake for stateless servers that serve `tools/list` directly. */
  skipInitialize?: boolean;
}

export interface HttpMcpClient extends McpLikeClient {
  /** Logical endpoint URL (redacted when needed by callers). */
  readonly url: string;
  /** Performs the MCP `initialize` handshake (idempotent & coalesced). */
  initialize(): Promise<void>;
  /** Returns the current `Mcp-Session-Id` header assigned by the server, if any. */
  getSessionId(): string | undefined;
  /** Sends a best-effort HTTP `DELETE` to terminate the remote MCP session. */
  close(): Promise<void>;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function buildAuthHeaders(options: HttpMcpClientOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  if (options.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      if (v !== undefined) headers[k] = v;
    }
  }
  if (options.apiKey) {
    const headerName = options.apiKeyHeader?.trim() || "Authorization";
    if (!hasHeaderCaseInsensitive(headers, headerName)) {
      headers[headerName] =
        headerName.toLowerCase() === "authorization" ? `Bearer ${options.apiKey}` : options.apiKey;
    }
  }
  return headers;
}

function combineSignals(
  timeoutMs: number | undefined,
  externalSignal?: AbortSignal
): { signal?: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  let timedOut = false;
  if ((!timeoutMs || timeoutMs <= 0) && !externalSignal) {
    return { signal: undefined, cleanup: () => {}, didTimeout: () => false };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`MCP HTTP request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
    didTimeout: () => timedOut,
  };
}

function parseSseDataBlock(block: string): string | null {
  const lines = block.split("\n");
  const dataLines: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  const payload = dataLines.join("\n").trim();
  if (!payload || payload === "[DONE]") return null;
  return payload;
}

async function readJsonRpcFromSse(
  response: Response,
  requestId: number
): Promise<JsonRpcResponse | null> {
  if (!response.body) {
    const text = await response.text();
    const blocks = text.replace(/\r\n/g, "\n").split("\n\n");
    for (const block of blocks) {
      const payload = parseSseDataBlock(block);
      if (!payload) continue;
      try {
        const parsed = JSON.parse(payload) as JsonRpcResponse;
        if (parsed && parsed.id === requestId) return parsed;
      } catch {
        // Ignore malformed SSE event chunks
      }
    }
    return null;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: true });
      }
      const normalized = buffer.replace(/\r\n/g, "\n");
      const parts = normalized.split("\n\n");
      buffer = parts.pop() ?? "";

      for (const block of parts) {
        const payload = parseSseDataBlock(block);
        if (!payload) continue;
        try {
          const parsed = JSON.parse(payload) as JsonRpcResponse;
          if (parsed && parsed.id === requestId) {
            await reader.cancel().catch(() => {});
            return parsed;
          }
        } catch {
          // Ignore non-JSON SSE events
        }
      }

      if (done) {
        buffer += decoder.decode();
        if (buffer.trim()) {
          const payload = parseSseDataBlock(buffer.replace(/\r\n/g, "\n"));
          if (payload) {
            try {
              const parsed = JSON.parse(payload) as JsonRpcResponse;
              if (parsed && parsed.id === requestId) return parsed;
            } catch {
              // Ignore trailing noise
            }
          }
        }
        return null;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore if already released/cancelled
    }
  }
}

async function parseRpcResponse(
  response: Response,
  requestId: number,
  redactedUrl: string
): Promise<JsonRpcResponse> {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();

  if (contentType.includes("text/event-stream")) {
    const matched = await readJsonRpcFromSse(response, requestId);
    if (!matched) {
      throw new Error(`MCP server ${redactedUrl} closed SSE stream without response for request #${requestId}`);
    }
    return matched;
  }

  const text = await response.text();
  if (!text.trim()) {
    throw new Error(`MCP server ${redactedUrl} returned an empty response for request #${requestId}`);
  }
  let parsed: JsonRpcResponse | JsonRpcResponse[];
  try {
    parsed = JSON.parse(text) as JsonRpcResponse | JsonRpcResponse[];
  } catch (err) {
    throw new Error(
      `MCP server ${redactedUrl} returned invalid JSON for request #${requestId}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (Array.isArray(parsed)) {
    const found = parsed.find((item) => item && item.id === requestId);
    if (!found) {
      throw new Error(`MCP server ${redactedUrl} batch response did not include id #${requestId}`);
    }
    return found;
  }
  return parsed;
}

class StreamableHttpMcpClient implements HttpMcpClient {
  public readonly url: string;
  private readonly redactedUrl: string;
  private readonly baseHeaders: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly protocolVersion: string;
  private readonly clientInfo: { name: string; version: string };
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly skipInitialize: boolean;

  private sessionId?: string;
  private initialized = false;
  private initPromise?: Promise<void>;
  private closeEpoch = 0;
  private nextId = 1;

  constructor(options: HttpMcpClientOptions) {
    if (!options?.url || typeof options.url !== "string" || !options.url.trim()) {
      throw new InvalidRequestError("createHttpMcpClient requires a non-empty url");
    }
    this.url = options.url.trim();
    this.redactedUrl = redactUrl(this.url);
    this.baseHeaders = buildAuthHeaders(options);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.protocolVersion = options.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION;
    this.clientInfo = options.clientInfo ?? { name: "ai-session", version: "1.0.0" };
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw new InvalidRequestError("No fetch implementation available for HTTP MCP client");
    }
    this.skipInitialize = Boolean(options.skipInitialize);
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  private buildRequestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.baseHeaders,
    };
    if (this.sessionId && !hasHeaderCaseInsensitive(headers, "mcp-session-id")) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }
    return headers;
  }

  private captureSessionId(res: Response): void {
    const sid = res.headers.get("mcp-session-id") ?? res.headers.get("Mcp-Session-Id");
    if (sid) {
      this.sessionId = sid;
    }
  }

  private async runWithSignal<T>(
    signal: AbortSignal | undefined,
    fn: (effectiveSignal?: AbortSignal) => Promise<T>
  ): Promise<T> {
    const { signal: effectiveSignal, cleanup, didTimeout } = combineSignals(this.timeoutMs, signal);
    try {
      return await fn(effectiveSignal);
    } catch (err) {
      if (didTimeout()) {
        throw new Error(`MCP request to ${this.redactedUrl} timed out after ${this.timeoutMs}ms`);
      }
      throw err;
    } finally {
      cleanup();
    }
  }

  private async postJsonRpc(
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Response> {
    return this.fetchImpl(this.url, {
      method: "POST",
      headers: this.buildRequestHeaders(),
      body: JSON.stringify(body),
      signal,
    });
  }

  private async deleteSession(sid: string): Promise<void> {
    const { signal, cleanup } = combineSignals(Math.min(this.timeoutMs, 5_000));
    try {
      const headers: Record<string, string> = {
        ...this.baseHeaders,
        "Mcp-Session-Id": sid,
      };
      const res = await this.fetchImpl(this.url, {
        method: "DELETE",
        headers,
        signal,
      });
      await res.body?.cancel?.().catch(() => {});
    } catch {
      // Best-effort session teardown
    } finally {
      cleanup();
    }
  }

  async initialize(): Promise<void> {
    if (this.skipInitialize || this.initialized) return;
    if (this.initPromise) return this.initPromise;

    const myEpoch = this.closeEpoch;
    const promise = (async () => {
      const requestId = this.nextId++;
      let capturedSid: string | undefined;

      const rpc = await this.runWithSignal(undefined, async (effectiveSignal) => {
        const res = await this.postJsonRpc(
          {
            jsonrpc: "2.0",
            id: requestId,
            method: "initialize",
            params: {
              protocolVersion: this.protocolVersion,
              capabilities: {},
              clientInfo: this.clientInfo,
            },
          },
          effectiveSignal
        );
        const sid = res.headers.get("mcp-session-id") ?? res.headers.get("Mcp-Session-Id");
        if (sid) capturedSid = sid;
        if (this.closeEpoch === myEpoch) {
          this.captureSessionId(res);
        }

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(
            `MCP initialize failed (${res.status}) at ${this.redactedUrl}${text ? `: ${text.slice(0, 300)}` : ""}`
          );
        }

        return parseRpcResponse(res, requestId, this.redactedUrl);
      });

      // If close() ran while initialize() was in flight, tear down the zombie session instead of saving it
      if (this.closeEpoch !== myEpoch) {
        if (capturedSid) {
          await this.deleteSession(capturedSid);
        }
        return;
      }

      if (rpc.error) {
        throw new Error(
          `MCP initialize error (${rpc.error.code ?? "unknown"}) at ${this.redactedUrl}: ${rpc.error.message ?? "Unknown error"}`
        );
      }

      this.initialized = true;

      // Best-effort `notifications/initialized` notification (servers may respond 202/204/200)
      try {
        await this.runWithSignal(undefined, async (effectiveSignal) => {
          const notifyRes = await this.postJsonRpc(
            {
              jsonrpc: "2.0",
              method: "notifications/initialized",
            },
            effectiveSignal
          );
          if (this.closeEpoch === myEpoch) {
            this.captureSessionId(notifyRes);
          }
          await notifyRes.body?.cancel?.().catch(() => {});
        });
      } catch {
        // Non-fatal: some stateless HTTP MCP servers do not require or handle notifications
      }
    })();

    this.initPromise = promise;
    try {
      await promise;
    } finally {
      if (this.initPromise === promise) {
        this.initPromise = undefined;
      }
    }
  }

  private async callRpc<T>(
    method: string,
    params?: Record<string, unknown>,
    options?: { signal?: AbortSignal; allowReinit?: boolean }
  ): Promise<T> {
    if (!this.skipInitialize && !this.initialized) {
      await this.initialize();
    }

    const myEpoch = this.closeEpoch;
    const requestId = this.nextId++;
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      id: requestId,
      method,
    };
    if (params !== undefined) {
      payload.params = params;
    }

    const hadSessionId = Boolean(this.sessionId);
    const outcome = await this.runWithSignal(options?.signal, async (effectiveSignal) => {
      const res = await this.postJsonRpc(payload, effectiveSignal);
      if (this.closeEpoch === myEpoch) {
        this.captureSessionId(res);
      }

      // Recover once if the remote server expired our Mcp-Session-Id (MCP Streamable HTTP spec uses 404)
      if (res.status === 404 && hadSessionId && options?.allowReinit !== false && !this.skipInitialize) {
        await res.body?.cancel?.().catch(() => {});
        return { reinit: true as const };
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `MCP "${method}" failed (${res.status}) at ${this.redactedUrl}${text ? `: ${text.slice(0, 300)}` : ""}`
        );
      }

      const rpc = await parseRpcResponse(res, requestId, this.redactedUrl);
      return { reinit: false as const, rpc };
    });

    if (outcome.reinit) {
      if (this.closeEpoch !== myEpoch) {
        throw new Error(`MCP HTTP client at ${this.redactedUrl} was closed`);
      }
      this.sessionId = undefined;
      this.initialized = false;
      await this.initialize();
      return this.callRpc<T>(method, params, { ...options, allowReinit: false });
    }

    const { rpc } = outcome;
    if (rpc.error) {
      throw new Error(
        `MCP "${method}" error (${rpc.error.code ?? "unknown"}) at ${this.redactedUrl}: ${rpc.error.message ?? "Unknown error"}`
      );
    }

    return rpc.result as T;
  }

  async listTools(): Promise<{ tools: McpToolDefinition[] }> {
    const allTools: McpToolDefinition[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();

    for (let page = 0; page < MAX_LIST_TOOLS_PAGES; page++) {
      const result = await this.callRpc<{
        tools?: McpToolDefinition[];
        nextCursor?: string;
      }>("tools/list", cursor ? { cursor } : undefined);

      if (Array.isArray(result?.tools)) {
        allTools.push(...result.tools);
      }

      const nextCursor = result?.nextCursor;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return { tools: allTools };
  }

  async callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    options?: { signal?: AbortSignal }
  ): Promise<McpToolCallResult> {
    return this.callRpc<McpToolCallResult>(
      "tools/call",
      {
        name: params.name,
        arguments: params.arguments ?? {},
      },
      { signal: options?.signal }
    );
  }

  async close(): Promise<void> {
    this.closeEpoch++;
    const sid = this.sessionId;
    this.sessionId = undefined;
    this.initialized = false;
    this.initPromise = undefined;
    if (!sid) return;
    await this.deleteSession(sid);
  }
}

/**
 * Creates a zero-dependency MCP Streamable HTTP client (`listTools` + `callTool` + `close`)
 * compatible with both Node.js (>= 20) and Edge/Workers runtimes.
 */
export function createHttpMcpClient(options: HttpMcpClientOptions): HttpMcpClient {
  return new StreamableHttpMcpClient(options);
}
