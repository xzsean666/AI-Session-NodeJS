import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { InvalidRequestError } from "../types/errors.js";
import type { McpLikeClient, McpToolCallResult, McpToolDefinition } from "./mcp-adapter.js";
import { DEFAULT_MCP_PROTOCOL_VERSION } from "./mcp-http-client.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_LIST_TOOLS_PAGES = 20;
const MAX_STDERR_BYTES = 4_096;

export interface StdioMcpClientOptions {
  /** Executable command to launch (e.g. `"node"`, `"npx"`, `"python3"`, or a binary path). */
  command: string;
  /** Arguments passed to the subprocess. */
  args?: string[];
  /** Optional environment variables merged over `process.env`. */
  env?: Record<string, string | undefined>;
  /** Optional working directory for the subprocess. */
  cwd?: string;
  /** Per-request timeout in milliseconds (default: `30000`). */
  timeoutMs?: number;
  /** MCP protocol version string sent during handshake (default: `"2025-03-26"`). */
  protocolVersion?: string;
  /** Client metadata sent during `initialize`. */
  clientInfo?: { name: string; version: string };
}

export interface StdioMcpClient extends McpLikeClient {
  /** Performs the MCP `initialize` handshake (idempotent & coalesced). */
  initialize(): Promise<void>;
  /** Gracefully terminates the spawned MCP subprocess and rejects any pending requests. */
  close(): Promise<void>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

class LocalStdioMcpClient implements StdioMcpClient {
  private readonly options: StdioMcpClientOptions;
  private readonly timeoutMs: number;
  private readonly protocolVersion: string;
  private readonly clientInfo: { name: string; version: string };

  private child?: ChildProcessWithoutNullStreams;
  private stdoutBuffer = "";
  private stderrTail = "";
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private initialized = false;
  private initPromise?: Promise<void>;
  private closed = false;

  constructor(options: StdioMcpClientOptions) {
    if (!options?.command || typeof options.command !== "string" || !options.command.trim()) {
      throw new InvalidRequestError("createStdioMcpClient requires a non-empty command");
    }
    this.options = options;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.protocolVersion = options.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION;
    this.clientInfo = options.clientInfo ?? { name: "ai-session", version: "1.0.0" };
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.closed) {
      throw new Error("Stdio MCP client has been closed");
    }
    if (this.child) {
      return this.child;
    }

    const child = spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd,
      env: this.options.env ? { ...process.env, ...this.options.env } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.stdin.on("error", () => {
      // Handled via exit/write callbacks; prevent unhandled EPIPE crashes
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.stdoutBuffer += chunk;
      const lines = this.stdoutBuffer.split(/\r?\n/);
      this.stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(trimmed) as JsonRpcResponse;
        } catch {
          continue;
        }
        if (typeof msg?.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            entry.cleanup();
            if (msg.error) {
              entry.reject(
                new Error(
                  `MCP stdio error (${msg.error.code ?? "unknown"}): ${msg.error.message ?? "Unknown error"}`
                )
              );
            } else {
              entry.resolve(msg.result);
            }
          }
        }
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail += chunk;
      if (this.stderrTail.length > MAX_STDERR_BYTES) {
        this.stderrTail = this.stderrTail.slice(-MAX_STDERR_BYTES);
      }
    });

    child.on("error", (err) => {
      this.failAllPending(new Error(`MCP stdio process "${this.options.command}" error: ${err.message}`));
    });

    child.on("exit", (code, signal) => {
      const detail = this.stderrTail.trim();
      this.child = undefined;
      this.initialized = false;
      this.failAllPending(
        new Error(
          `MCP stdio process "${this.options.command}" exited (code=${code ?? "null"}, signal=${signal ?? "null"})${detail ? `: ${detail.slice(-400)}` : ""}`
        )
      );
    });

    this.child = child;
    return child;
  }

  private failAllPending(err: Error): void {
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) {
      entry.cleanup();
      entry.reject(err);
    }
  }

  private sendNotification(method: string, params?: Record<string, unknown>): void {
    if (!this.child || this.closed) return;
    const msg: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    try {
      this.child.stdin.write(`${JSON.stringify(msg)}\n`);
    } catch {
      // Best-effort notification
    }
  }

  private sendRequest<T>(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ?? Object.assign(new Error("The operation was aborted"), { name: "AbortError" })
      );
    }

    const child = this.ensureProcess();
    const id = this.nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        entry.reject(
          signal?.reason instanceof Error
            ? signal.reason
            : Object.assign(
                new Error(typeof signal?.reason === "string" ? signal.reason : "The operation was aborted"),
                { name: "AbortError" }
              )
        );
      };

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (this.timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          entry.cleanup();
          entry.reject(new Error(`MCP stdio "${method}" timed out after ${this.timeoutMs}ms`));
        }, this.timeoutMs);
      }

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup,
      });

      child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (!err) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        entry.reject(err);
      });
    });
  }

  async initialize(): Promise<void> {
    if (this.closed) {
      throw new Error("Stdio MCP client has been closed");
    }
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    const promise = (async () => {
      await this.sendRequest("initialize", {
        protocolVersion: this.protocolVersion,
        capabilities: {},
        clientInfo: this.clientInfo,
      });
      if (this.closed) return;
      this.initialized = true;
      this.sendNotification("notifications/initialized");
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

  async listTools(): Promise<{ tools: McpToolDefinition[] }> {
    if (!this.initialized) {
      await this.initialize();
    }

    const allTools: McpToolDefinition[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();

    for (let page = 0; page < MAX_LIST_TOOLS_PAGES; page++) {
      const result = await this.sendRequest<{
        tools?: McpToolDefinition[];
        nextCursor?: string;
      }>("tools/list", cursor ? { cursor } : undefined);

      if (Array.isArray(result?.tools)) {
        allTools.push(...result.tools);
      }
      const nextCursor = result?.nextCursor;
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return { tools: allTools };
  }

  async callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    options?: { signal?: AbortSignal }
  ): Promise<McpToolCallResult> {
    if (!this.initialized) {
      await this.initialize();
    }
    return this.sendRequest<McpToolCallResult>(
      "tools/call",
      {
        name: params.name,
        arguments: params.arguments ?? {},
      },
      options?.signal
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.initialized = false;
    this.initPromise = undefined;

    const child = this.child;
    this.child = undefined;
    this.failAllPending(new Error("Stdio MCP client closed"));

    if (!child || child.exitCode !== null || child.signalCode !== null) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };

      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already exited
        }
        done();
      }, 1_000);

      child.once("exit", done);
      try {
        child.stdin.end();
      } catch {
        // Ignore
      }
      try {
        child.kill("SIGTERM");
      } catch {
        done();
      }
    });
  }
}

/**
 * Node.js-only zero-dependency MCP stdio subprocess client (`listTools` + `callTool` + `close`).
 * Not exported from `ai-session/core` so Edge/Workers bundles stay free of `node:child_process`.
 */
export function createStdioMcpClient(options: StdioMcpClientOptions): StdioMcpClient {
  return new LocalStdioMcpClient(options);
}
