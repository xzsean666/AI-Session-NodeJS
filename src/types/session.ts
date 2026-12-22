import type { Message } from "./message.js";
import type { KnowledgeConfig } from "../knowledge/knowledge-manager.js";
import type { EndpointTarget, ReasoningSetting, TargetInfo } from "./provider.js";
import type { SessionMemoryOptions, SessionMemorySnapshot } from "./memory.js";

export interface PinnedTargetInfo {
  index?: number;
  baseUrl?: string;
  protocol?: string;
  model?: string;
}

export interface SessionData {
  userId: string;
  sessionId: string;
  systemContext?: string;
  messages: Message[];
  summary?: string;
  /**
   * Number of leading messages already incorporated into `summary`.
   * Used by `ContextManager` to perform incremental compaction without re-summarizing older turns.
   */
  compactedMessageCount?: number;
  /**
   * ID of the last message incorporated into `summary`, allowing resilient cursor lookup.
   */
  lastCompactedMessageId?: string;
  metadata?: Record<string, unknown>;
  pinnedTarget?: PinnedTargetInfo;
  /**
   * Persisted non-sensitive memory configuration snapshot for restoring session tags on reload.
   */
  memoryConfig?: SessionMemorySnapshot;
  createdAt: number;
  updatedAt: number;
}

export interface SessionOptions {
  userId: string;
  sessionId: string;
  /**
   * System prompt string, path to a markdown/code file or directory, or KnowledgeConfig.
   */
  system?: string | KnowledgeConfig;
  /**
   * System prompt string or KnowledgeConfig (alias for system).
   */
  systemContext?: string | KnowledgeConfig;
  metadata?: Record<string, unknown>;
  /**
   * Explicit target index, baseUrl string, or EndpointTarget to pin this session to.
   */
  pinnedTarget?: number | string | EndpointTarget;
  /**
   * Enable or disable session pinning for this session.
   * If omitted, follows the provider/client loadBalance configuration.
   */
  pinSession?: boolean;
  /**
   * Default reasoning/thinking mode for all turns in this session.
   * Overrides the client/provider default and can itself be overridden per call.
   */
  reasoning?: ReasoningSetting;
  /**
   * Enable and configure persistent cross-session memory for this session.
   * - `true`: enable with default private tag (`user:<userId>:default`)
   * - `string[]`: enable with shorthand tags (supports `shared:`, `project:`, `org:`, `team:`, or bare private tags)
   * - `SessionMemoryOptions`: full per-session memory options (`readTags`, `writeTags`, `allowSharedWrite`, etc.)
   */
  memory?: boolean | string[] | SessionMemoryOptions;
}

export interface SessionChatOptions {
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /**
   * Override reasoning/thinking mode for this single turn (`false` to disable, `true` to enable, or effort/options).
   */
  reasoning?: ReasoningSetting;
  customOptions?: Record<string, unknown>;
}

export interface SessionChatResult {
  message: Message;
  content: string;
  /** Optional reasoning/thinking text when reasoning mode is enabled and returned by the provider. */
  reasoning?: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  compacted?: boolean;
  cached?: boolean;
  target?: TargetInfo;
  raw?: unknown;
}
