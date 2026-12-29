import type { TargetInfo, Usage } from "./provider.js";

/**
 * Minimal structured logger interface compatible with `console`, `pino`, `winston`, and custom loggers.
 */
export interface Logger {
  debug?(message: string, meta?: Record<string, unknown>): void;
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
}

/**
 * Silent default logger so the SDK never pollutes stdout/stderr unexpectedly.
 */
export const noopLogger: Logger = {};

export interface RequestStartEvent {
  requestId?: string;
  userId?: string;
  sessionId?: string;
  protocol: string;
  model?: string;
  streaming: boolean;
  messageCount: number;
}

export interface RequestEndEvent {
  requestId?: string;
  userId?: string;
  sessionId?: string;
  protocol: string;
  model?: string;
  streaming: boolean;
  durationMs: number;
  usage?: Usage;
  cached?: boolean;
  compacted?: boolean;
  target?: TargetInfo;
  toolCallCount?: number;
}

export interface RequestErrorEvent {
  requestId?: string;
  userId?: string;
  sessionId?: string;
  protocol: string;
  model?: string;
  streaming: boolean;
  durationMs: number;
  error: unknown;
}

export interface RetryEvent {
  protocol: string;
  url: string;
  attempt: number;
  maxRetries: number;
  delayMs: number;
  statusCode?: number;
  reason: "http_status" | "timeout" | "network_error";
}

export interface FailoverEvent {
  protocol: string;
  sessionId?: string;
  fromIndex: number;
  fromBaseUrl: string;
  statusCode?: number;
  reason: "rate_limit" | "auth_error" | "server_error" | "network_error";
  error: unknown;
}

export interface CacheHitEvent {
  protocol: string;
  model?: string;
  key: string;
  streaming: boolean;
}

export interface CompactEvent {
  userId?: string;
  sessionId?: string;
  compactedMessages: number;
  totalMessages: number;
  summaryLength: number;
}

export interface ToolCallEvent {
  userId?: string;
  sessionId?: string;
  round: number;
  toolName: string;
  callId: string;
  durationMs: number;
  ok: boolean;
  error?: unknown;
}

export interface KnowledgeSearchEvent {
  userId?: string;
  query: string;
  kbs: string[];
  readTags: string[];
  matchedKbs: string[];
  matchedTags: string[];
  chunkCount: number;
  durationMs: number;
}

/**
 * Fail-open lifecycle hooks for observability, billing metrics, tracing, and alerting.
 */
export interface AIClientHooks {
  onRequestStart?: (event: RequestStartEvent) => void;
  onRequestEnd?: (event: RequestEndEvent) => void;
  onRequestError?: (event: RequestErrorEvent) => void;
  onRequestCancel?: (event: RequestErrorEvent) => void;
  onRetry?: (event: RetryEvent) => void;
  onFailover?: (event: FailoverEvent) => void;
  onCacheHit?: (event: CacheHitEvent) => void;
  onCompact?: (event: CompactEvent) => void;
  onToolCall?: (event: ToolCallEvent) => void;
  onKnowledgeSearch?: (event: KnowledgeSearchEvent) => void;
}

/**
 * Cache utilization metrics returned by `ResponseCache.getStats()`.
 */
export interface CacheStats {
  hits: number;
  misses: number;
  evictions: number;
  size: number;
  maxEntries: number;
  hitRate: number;
}

/**
 * Per-target health snapshot reported by `LoadBalancedProvider.getHealth()`.
 */
export interface TargetHealth {
  index: number;
  baseUrl: string;
  protocol: string;
  model: string;
  status: "healthy" | "cooling_down";
  cooldownRemainingMs: number;
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  avgLatencyMs: number;
  lastError?: string;
  lastSuccessAt?: number;
  lastFailureAt?: number;
}

/**
 * Aggregate health snapshot reported by `LoadBalancedProvider.getHealth()`.
 */
export interface LoadBalancerHealth {
  strategy: string;
  totalTargets: number;
  healthyTargets: number;
  coolingDownTargets: number;
  pinnedSessions: number;
  targets: TargetHealth[];
}

/**
 * Aggregate runtime health report returned by `AIClient.getHealth()`.
 */
export interface AIClientHealth {
  ok: boolean;
  provider: {
    protocol: string;
    loadBalancer?: LoadBalancerHealth;
  };
  cache?: CacheStats;
  storage: {
    type: string;
    cachedSessions?: number;
    schemaVersion?: number;
  };
  knowledge?: {
    enabled: boolean;
    kb?: {
      sources: number;
      docs: number;
      chunks: number;
      hasFTS5: boolean;
    };
    tag?: {
      sources: number;
      docs: number;
      chunks: number;
      tags: number;
      hasFTS5: boolean;
    };
    cache?: {
      entries: number;
      fresh: number;
      stale: number;
      expired: number;
      webSearchEntries: number;
      toolEntries: number;
      mcpEntries: number;
      hasFTS5: boolean;
    };
  };
  memory?: {
    enabled: boolean;
    totalMemories?: number;
    activeMemories?: number;
    tagCount?: number;
  };
  tools?: {
    count: number;
    sources: string[];
    pendingMcp: number;
    failedMcp: number;
  };
  sessionRecall?: {
    enabled: boolean;
    entries?: number;
    meaningfulEntries?: number;
    llmSummarizedEntries?: number;
    hasFTS5?: boolean;
    vectorEnabled?: boolean;
    pendingSummaries?: number;
  };
  timestamp: number;
}

/**
 * Safely executes a telemetry hook in fail-open mode so observability never breaks user requests.
 */
export function safeInvokeHook<T>(
  hook: ((event: T) => void) | undefined,
  event: T
): void {
  if (!hook) return;
  try {
    hook(event);
  } catch {
    // Telemetry hooks must never fail the active operation
  }
}
