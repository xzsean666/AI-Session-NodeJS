import { type Message, extractTextFromContent, toChatMessage } from "../types/message.js";
import type { ChatMessage } from "../types/provider.js";
import {
  DEFAULT_MEMORY_DEFAULTS,
  type MemoryHooks,
  type ResolvedSessionTags,
  type SessionMemoryOptions,
  type SessionMemorySnapshot,
  type SessionMemorySource,
} from "../types/memory.js";
import type { MemoryManager } from "../memory/memory-manager.js";
import {
  defaultTokenEstimator,
  estimateMessageTokens,
  type TokenEstimatorFn,
} from "../context/token-estimator.js";

export function mergeMemorySources(
  base?: SessionMemorySource[],
  extra?: SessionMemorySource[]
): SessionMemorySource[] {
  const byId = new Map<string, SessionMemorySource>();
  for (const list of [base, extra]) {
    if (!list) continue;
    for (const src of list) {
      if (!src || !src.id || !Array.isArray(src.readTags) || src.readTags.length === 0) {
        continue;
      }
      byId.set(src.id, {
        ...src,
        readTags: [...src.readTags],
        ...(src.retrieval ? { retrieval: { ...src.retrieval } } : {}),
      });
    }
  }
  return Array.from(byId.values());
}

export function buildMemorySnapshot(
  sessionMemoryOptions?: SessionMemoryOptions,
  memorySources?: SessionMemorySource[]
): SessionMemorySnapshot | undefined {
  const persistedSources = (memorySources ?? sessionMemoryOptions?.memorySources ?? [])
    .filter((s) => s.persist === true)
    .map((s) => ({
      ...s,
      readTags: [...s.readTags],
      ...(s.retrieval ? { retrieval: { ...s.retrieval } } : {}),
    }));

  const memEnabled = Boolean(sessionMemoryOptions && sessionMemoryOptions.enabled !== false);
  if (!memEnabled && persistedSources.length === 0) {
    return undefined;
  }
  return {
    enabled: memEnabled,
    tags: sessionMemoryOptions?.tags,
    readTags: sessionMemoryOptions?.readTags,
    writeTags: sessionMemoryOptions?.writeTags,
    ...(persistedSources.length > 0 ? { memorySources: persistedSources } : {}),
    extractMode: sessionMemoryOptions?.extractMode,
    injectionPosition: sessionMemoryOptions?.injectionPosition,
    allowSharedWrite: sessionMemoryOptions?.allowSharedWrite,
  };
}

export function getEffectiveMemoryHooks(
  memoryManager?: MemoryManager,
  sessionMemoryOptions?: SessionMemoryOptions
): MemoryHooks | undefined {
  const globalHooks = memoryManager?.config.hooks;
  const sessionHooks = sessionMemoryOptions?.hooks;
  if (!globalHooks) return sessionHooks;
  if (!sessionHooks) return globalHooks;
  return {
    onMemoryRetrieved: (info) => {
      try {
        globalHooks.onMemoryRetrieved?.(info);
      } catch {
        // fail-open
      }
      try {
        sessionHooks.onMemoryRetrieved?.(info);
      } catch {
        // fail-open
      }
    },
    onMemoryExtracted: (info) => {
      try {
        globalHooks.onMemoryExtracted?.(info);
      } catch {
        // fail-open
      }
      try {
        sessionHooks.onMemoryExtracted?.(info);
      } catch {
        // fail-open
      }
    },
    onMemoryError: (info) => {
      try {
        globalHooks.onMemoryError?.(info);
      } catch {
        // fail-open
      }
      try {
        sessionHooks.onMemoryError?.(info);
      } catch {
        // fail-open
      }
    },
  };
}

export function getEffectiveBoundaryTags(
  memoryManager?: MemoryManager,
  sessionMemoryOptions?: SessionMemoryOptions
) {
  return sessionMemoryOptions?.boundaryTags ?? memoryManager?.config.boundaryTags;
}

export function getEffectiveExtractMode(
  memoryManager?: MemoryManager,
  sessionMemoryOptions?: SessionMemoryOptions
) {
  const override = sessionMemoryOptions?.extractMode;
  const extractor = memoryManager?.getExtractor(override);
  return (
    extractor?.mode ??
    override ??
    memoryManager?.config.extractMode ??
    DEFAULT_MEMORY_DEFAULTS.extractMode
  );
}

export function getPreviousUserText(
  messages: Message[],
  currentMsgId: string
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && m.id !== currentMsgId) {
      return extractTextFromContent(m.content);
    }
  }
  return undefined;
}

export function injectEphemeralMemoryIntoMessages(
  messages: ChatMessage[],
  memoryBlock: string,
  maxContextTokens?: number,
  systemPrompt?: string,
  tokenEstimator: TokenEstimatorFn = defaultTokenEstimator
): ChatMessage[] {
  const cloned = messages.map((m) => toChatMessage(m, { cloneContent: true }));

  // Locate the last user message to attach the untrusted memory container right before it
  let lastUserIdx = -1;
  for (let i = cloned.length - 1; i >= 0; i--) {
    if (cloned[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) return cloned;

  const target = cloned[lastUserIdx];
  if (typeof target.content === "string") {
    target.content = `${memoryBlock}\n\n${target.content}`;
  } else if (Array.isArray(target.content)) {
    target.content = [{ type: "text", text: `${memoryBlock}\n\n` }, ...target.content];
  }

  // Drop oldest non-final messages if combined prompt would overflow maxContextTokens
  if (maxContextTokens !== undefined) {
    const memTokens = tokenEstimator(memoryBlock) + 8;
    const sysTokens = systemPrompt ? tokenEstimator(systemPrompt) : 0;
    let total = sysTokens + memTokens;
    for (const m of messages) {
      total += estimateMessageTokens(m, tokenEstimator);
    }
    while (total > maxContextTokens && cloned.length > 1 && lastUserIdx > 0) {
      const dropped = cloned.shift()!;
      lastUserIdx--;
      total -= estimateMessageTokens(dropped, tokenEstimator);
    }
    // Never leave leading orphaned `role: "tool"` messages after trimming
    while (cloned.length > 1 && lastUserIdx > 0 && cloned[0].role === "tool") {
      const dropped = cloned.shift()!;
      lastUserIdx--;
      total -= estimateMessageTokens(dropped, tokenEstimator);
    }
  }

  return cloned;
}

export async function runPostTurnMemoryExtraction(params: {
  userId: string;
  sessionId: string;
  memoryManager?: MemoryManager;
  sessionMemoryOptions?: SessionMemoryOptions;
  resolvedMemoryTags?: ResolvedSessionTags;
  pendingMemoryOps: Set<Promise<void>>;
  userMessage: Message;
  assistantRawText?: string;
  extractedJsonText?: string | null;
  truncated?: boolean;
}): Promise<void> {
  const {
    userId,
    sessionId,
    memoryManager,
    sessionMemoryOptions,
    resolvedMemoryTags,
    pendingMemoryOps,
  } = params;

  if (!memoryManager || !resolvedMemoryTags || resolvedMemoryTags.writeTags.length === 0) {
    return;
  }

  const hooks = getEffectiveMemoryHooks(memoryManager, sessionMemoryOptions);
  const extractor = memoryManager.getExtractor(sessionMemoryOptions?.extractMode);
  const security = {
    ...memoryManager.config.security,
    ...sessionMemoryOptions?.security,
    allowSharedWrite:
      sessionMemoryOptions?.allowSharedWrite ??
      sessionMemoryOptions?.security?.allowSharedWrite ??
      memoryManager.config.security?.allowSharedWrite ??
      DEFAULT_MEMORY_DEFAULTS.allowSharedWrite,
  };

  const userText = extractTextFromContent(params.userMessage.content);

  const task = (async () => {
    try {
      const result = await extractor.extract({
        userId,
        sessionId,
        sourceMsgId: params.userMessage.id,
        userText,
        assistantRawText: params.assistantRawText,
        extractedJsonText: params.extractedJsonText,
        truncated: params.truncated,
        writeTags: resolvedMemoryTags.writeTags,
        extractLanguage:
          sessionMemoryOptions?.extractLanguage ?? memoryManager.config.extractLanguage,
        security,
        onError: hooks?.onMemoryError,
      });

      if (!result.ok) {
        try {
          hooks?.onMemoryExtracted?.({
            userId,
            sessionId,
            mode: extractor.mode,
            skipped: false,
            reason: result.reason,
          });
        } catch {
          // fail-open
        }
        return;
      }

      if (result.skipped) {
        try {
          hooks?.onMemoryExtracted?.({
            userId,
            sessionId,
            mode: extractor.mode,
            skipped: true,
            reason: result.reason,
          });
        } catch {
          // fail-open
        }
        return;
      }

      try {
        hooks?.onMemoryExtracted?.({
          userId,
          sessionId,
          mode: extractor.mode,
          candidate: result.candidate,
          skipped: false,
        });
      } catch {
        // fail-open
      }

      await memoryManager.ingest(result.candidate, {
        allowSharedWrite: security.allowSharedWrite,
        enableConflictResolution:
          sessionMemoryOptions?.retention?.enableConflictResolution ??
          memoryManager.config.retention?.enableConflictResolution,
        maxEntriesPerTag:
          sessionMemoryOptions?.retention?.maxEntriesPerTag ??
          memoryManager.config.retention?.maxEntriesPerTag,
        dedupJaccardThreshold:
          sessionMemoryOptions?.retention?.dedupJaccardThreshold ??
          memoryManager.config.retention?.dedupJaccardThreshold,
        hooks,
      });
    } catch (err) {
      try {
        hooks?.onMemoryError?.({
          stage: "extract",
          error: err,
          detail: "Post-turn memory pipeline failed",
        });
      } catch {
        // fail-open
      }
    }
  })();

  pendingMemoryOps.add(task);
  (memoryManager as MemoryManager & { trackExtraction?: (p: Promise<void>) => void }).trackExtraction?.(task);
  task.finally(() => {
    pendingMemoryOps.delete(task);
  });

  // Inline mode parses locally + writes to local SQLite (<0.5ms) so subsequent turns never race.
  // Async mode runs out-of-band without blocking the reply.
  if (extractor.mode === "inline") {
    await task;
  }
}
