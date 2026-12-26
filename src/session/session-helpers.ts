import { extractTextFromContent, type Message } from "../types/message.js";
import type { ToolDefinition } from "../types/provider.js";
import type { SessionData, ToolSpec } from "../types/session.js";
import type { AIClientHooks, Logger } from "../types/telemetry.js";
import { safeInvokeHook } from "../types/telemetry.js";
import type { ExternalCacheService } from "../knowledge/external-cache-service.js";
import { notifyToolCacheHit } from "../knowledge/external-cache-service.js";

export interface PreparedTools {
  toolDefs?: ToolDefinition[];
  toolMap: Map<string, ToolSpec>;
}

/**
 * Separates wire-serializable `ToolDefinition[]` from executable `ToolSpec` lookup map.
 */
export function prepareTools(tools?: ToolSpec[]): PreparedTools {
  const toolMap = new Map<string, ToolSpec>();
  if (!tools || tools.length === 0) {
    return { toolDefs: undefined, toolMap };
  }
  const toolDefs: ToolDefinition[] = [];
  for (const t of tools) {
    toolDefs.push({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    });
    toolMap.set(t.name, t);
  }
  return { toolDefs, toolMap };
}

const KNOWLEDGE_TOOL_MARKER = Symbol.for("ai-session.readOnlyKnowledgeTool");

const REFUSAL_OR_UNCERTAINTY_RE =
  /(?:i['’]?m not able to|i am not able to|i cannot (?:look up|access|check|find|retrieve)|i can['’]?t (?:look up|access|check|find|retrieve)|i don['’]?t have access|i do not have access|i['’]?m not sure which|i am not sure which|unable to (?:look up|access|check|retrieve)|don['’]?t know (?:the|which|your)|no access to|无法(?:查看|查询|访问|获取)|不能(?:查看|查询|访问)|没有权限|找不到相关|不确定|不清楚|不知道|アクセスできません|確認できません|調べられません|分かりません|わかりません)/i;

/**
 * Detects whether a model prematurely refused or claimed lack of access without calling tools.
 */
export function looksLikeKnowledgeRefusal(text: string): boolean {
  const trimmed = text?.trim();
  if (!trimmed || trimmed.length < 8) return false;
  return REFUSAL_OR_UNCERTAINTY_RE.test(trimmed);
}

/**
 * Returns the name of the unique read-only knowledge lookup tool registered on a session, if any.
 */
export function findReadOnlyKnowledgeToolName(toolMap: Map<string, ToolSpec>): string | undefined {
  let found: string | undefined;
  for (const [name, spec] of toolMap.entries()) {
    if (
      typeof spec.execute === "function" &&
      Boolean((spec as unknown as Record<symbol, unknown>)[KNOWLEDGE_TOOL_MARKER])
    ) {
      if (found !== undefined) return undefined; // ambiguous when multiple knowledge tools are attached
      found = name;
    }
  }
  return found;
}

import { defaultTokenEstimator, estimateMessageTokens } from "../context/token-estimator.js";

/**
 * Estimates total prompt tokens for calibration against provider-reported `usage.promptTokens`.
 */
export function estimatePromptTokens(
  systemPrompt: string | undefined,
  messages: Array<{
    role: string;
    content: string | unknown;
    toolCalls?: Array<{ name?: string; arguments?: unknown; rawArguments?: string }>;
    toolCallId?: string;
    name?: string;
  }>
): number {
  let total = systemPrompt ? defaultTokenEstimator(systemPrompt) : 0;
  for (let i = 0; i < messages.length; i++) {
    total += estimateMessageTokens(messages[i], defaultTokenEstimator);
  }
  return total;
}

async function runWithOptionalTimeout<T>(
  fn: (effectiveSignal?: AbortSignal) => Promise<T>,
  timeoutMs: number | undefined,
  toolName: string,
  parentSignal?: AbortSignal
): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) {
    return fn(parentSignal);
  }

  const toolAbort = new AbortController();
  const onParentAbort = () => {
    toolAbort.abort(parentSignal?.reason);
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      toolAbort.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const cleanup = () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
      toolAbort.signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        timedOut
          ? new Error(`Tool "${toolName}" timed out after ${timeoutMs}ms`)
          : (toolAbort.signal.reason ??
            Object.assign(new Error("The operation was aborted"), { name: "AbortError" }))
      );
    };
    const timer = setTimeout(() => {
      timedOut = true;
      toolAbort.abort(new Error(`Tool "${toolName}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    toolAbort.signal.addEventListener("abort", onAbort, { once: true });

    Promise.resolve()
      .then(() => fn(toolAbort.signal))
      .then(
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
          reject(
            timedOut ? new Error(`Tool "${toolName}" timed out after ${timeoutMs}ms`) : err
          );
        }
      );
  });
}

function extractEnvelopeError(serialized: string): string | undefined {
  const trimmed = serialized.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as {
      ok?: unknown;
      error?: unknown;
    };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error;
    }
    if (parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)) {
      const errObj = parsed.error as { message?: unknown; code?: unknown };
      if (typeof errObj.message === "string" && errObj.message.trim()) {
        return errObj.message;
      }
      if (typeof errObj.code === "string" && errObj.code.trim()) {
        return errObj.code;
      }
      return "Tool returned an error object";
    }
    if (parsed.ok === false) {
      return "Tool returned ok: false";
    }
  } catch {
    // non-JSON result
  }
  return undefined;
}

export interface ToolExecutionBatchResult<TCall> {
  call: TCall;
  serialized: string;
  error?: string;
  durationMs: number;
}

/**
 * Executes a single tool call requested by a model, emitting `onToolCall` telemetry
 * and serializing errors into JSON tool results so the model can self-recover.
 */
export async function executeToolCall(params: {
  call: {
    id: string;
    name: string;
    arguments?: Record<string, unknown>;
    argumentsParseError?: string;
  };
  toolMap: Map<string, ToolSpec>;
  round: number;
  userId: string;
  sessionId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  externalCache?: ExternalCacheService;
  hooks?: AIClientHooks;
  logger?: Logger;
}): Promise<string> {
  const {
    call,
    toolMap,
    round,
    userId,
    sessionId,
    signal,
    timeoutMs,
    externalCache,
    hooks,
    logger,
  } = params;
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error) {
      if (reason.name !== "AbortError") {
        const err = new Error(reason.message || "The operation was aborted");
        err.name = "AbortError";
        throw err;
      }
      throw reason;
    }
    const err = new Error(typeof reason === "string" ? reason : "The operation was aborted");
    err.name = "AbortError";
    throw err;
  }

  const spec = toolMap.get(call.name);
  const toolStart = Date.now();
  let serializedResult: string;
  let toolOk = true;
  let toolErr: unknown;

  if (call.argumentsParseError) {
    toolOk = false;
    toolErr = new Error(`Invalid JSON arguments: ${call.argumentsParseError}`);
    serializedResult = JSON.stringify({ error: (toolErr as Error).message });
  } else if (!spec || typeof spec.execute !== "function") {
    toolOk = false;
    toolErr = new Error(`Tool "${call.name}" is not executable`);
    serializedResult = JSON.stringify({ error: (toolErr as Error).message });
  } else {
    const callArgs = call.arguments ?? {};
    const cachedHit =
      externalCache && spec.knowledgeCache
        ? externalCache.lookupToolResult({ spec, args: callArgs })
        : null;
    if (cachedHit) {
      serializedResult = cachedHit.serialized;
      notifyToolCacheHit(spec, serializedResult);
    } else {
      try {
        const rawResult = await runWithOptionalTimeout(
          (effectiveSignal) =>
            Promise.resolve(
              spec.execute!(callArgs, {
                callId: call.id,
                toolName: call.name,
                userId,
                sessionId,
                signal: effectiveSignal,
              })
            ),
          timeoutMs,
          call.name,
          signal
        );
        serializedResult =
          typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult ?? null);
        const envelopeError = extractEnvelopeError(serializedResult);
        if (envelopeError !== undefined) {
          toolOk = false;
          toolErr = new Error(envelopeError);
        }
        if (externalCache && spec.knowledgeCache) {
          externalCache.saveToolResult({
            spec,
            args: callArgs,
            rawResult,
            serializedResult,
          });
        }
      } catch (err) {
        if ((err instanceof Error && err.name === "AbortError") || signal?.aborted) {
          throw err;
        }
        toolOk = false;
        toolErr = err;
        serializedResult = JSON.stringify({
          error: err instanceof Error ? err.message : String(err),
        });
        logger?.warn?.("Tool execution failed", {
          toolName: call.name,
          callId: call.id,
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  safeInvokeHook(hooks?.onToolCall, {
    userId,
    sessionId,
    round,
    toolName: call.name,
    callId: call.id,
    durationMs: Date.now() - toolStart,
    ok: toolOk,
    error: toolErr,
  });

  return serializedResult;
}

/**
 * Executes a batch of tool calls from a single assistant turn either in parallel (default)
 * or sequentially, always returning results in the original `calls` order.
 */
export async function executeToolCallsBatch<
  TCall extends {
    id: string;
    name: string;
    arguments?: Record<string, unknown>;
    argumentsParseError?: string;
  },
>(params: {
  calls: TCall[];
  toolMap: Map<string, ToolSpec>;
  round: number;
  userId: string;
  sessionId: string;
  parallel?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  externalCache?: ExternalCacheService;
  hooks?: AIClientHooks;
  logger?: Logger;
}): Promise<Array<ToolExecutionBatchResult<TCall>>> {
  const { calls, parallel = true, ...rest } = params;

  const runOne = async (call: TCall): Promise<ToolExecutionBatchResult<TCall>> => {
    const start = Date.now();
    const serialized = await executeToolCall({ call, ...rest });
    const durationMs = Date.now() - start;
    const error = extractEnvelopeError(serialized);
    return { call, serialized, error, durationMs };
  };

  if (parallel && calls.length > 1) {
    return Promise.all(calls.map(runOne));
  }

  const results: Array<ToolExecutionBatchResult<TCall>> = [];
  for (const call of calls) {
    if (params.signal?.aborted) {
      const reason = params.signal.reason;
      throw reason instanceof Error
        ? reason
        : Object.assign(new Error(typeof reason === "string" ? reason : "The operation was aborted"), {
            name: "AbortError",
          });
    }
    results.push(await runOne(call));
  }
  return results;
}

/**
 * Formats a `SessionData` record into human-readable Markdown, preserving `tool` role metadata.
 */
export function formatSessionAsMarkdown(data: SessionData): string {
  const lines: string[] = [
    `# Conversation: ${data.sessionId}`,
    `*User: ${data.userId} | Created: ${new Date(data.createdAt).toISOString()}*`,
    "",
  ];

  if (data.systemContext) {
    lines.push(`> **System Context:** ${data.systemContext}`, "");
  }
  if (data.summary) {
    lines.push(`> **Summary:** ${data.summary}`, "");
  }

  for (const msg of data.messages) {
    const time = msg.createdAt ? new Date(msg.createdAt).toLocaleTimeString() : "";
    let heading: string;
    if (msg.role === "user") {
      heading = "👤 User";
    } else if (msg.role === "assistant") {
      heading = "🤖 Assistant";
    } else if (msg.role === "tool") {
      const label = msg.name || msg.toolCallId;
      heading = label ? `🔧 Tool (${label})` : "🔧 Tool";
    } else {
      heading = "⚙️ System";
    }

    lines.push(`### ${heading} ${time ? `(${time})` : ""}`);
    const body = extractTextFromContent(msg.content);
    if (body) {
      lines.push(body);
    }
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      lines.push(
        ...msg.toolCalls.map(
          (tc) =>
            `- Tool Call \`${tc.name}\` (\`${tc.id}\`): \`${tc.rawArguments ?? JSON.stringify(tc.arguments ?? {})}\``
        )
      );
    }
    lines.push("");
  }

  return lines.join("\n").trim();
}

/**
 * Rolls back the most recent turn from `messages` in place.
 * Handles multi-round tool-calling turns (trailing assistant + tool results + intermediate tool-call assistant messages + triggering user message).
 */
export function rollbackLastTurn(messages: Message[]): {
  userMessage?: Message;
  assistantMessage?: Message;
  removedMessages: Message[];
} | null {
  if (messages.length === 0) {
    return null;
  }

  const removedMessages: Message[] = [];
  let assistantMessage: Message | undefined;
  let userMessage: Message | undefined;

  while (messages.length > 0) {
    const tail = messages[messages.length - 1];
    if (tail.role === "assistant") {
      const popped = messages.pop()!;
      removedMessages.unshift(popped);
      if (!assistantMessage) {
        assistantMessage = popped;
      }
      continue;
    }
    if (tail.role === "tool") {
      removedMessages.unshift(messages.pop()!);
      continue;
    }
    if (tail.role === "user") {
      userMessage = messages.pop()!;
      removedMessages.unshift(userMessage);
      break;
    }
    break;
  }

  if (removedMessages.length === 0) {
    return null;
  }

  return { userMessage, assistantMessage, removedMessages };
}
