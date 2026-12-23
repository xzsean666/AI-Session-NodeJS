import { extractTextFromContent, type Message } from "../types/message.js";
import type { ToolDefinition } from "../types/provider.js";
import type { SessionData, ToolSpec } from "../types/session.js";
import type { AIClientHooks, Logger } from "../types/telemetry.js";
import { safeInvokeHook } from "../types/telemetry.js";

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
  hooks?: AIClientHooks;
  logger?: Logger;
}): Promise<string> {
  const { call, toolMap, round, userId, sessionId, signal, hooks, logger } = params;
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
    try {
      const rawResult = await spec.execute(call.arguments ?? {}, {
        callId: call.id,
        toolName: call.name,
        userId,
        sessionId,
        signal,
      });
      serializedResult =
        typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult ?? null);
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
