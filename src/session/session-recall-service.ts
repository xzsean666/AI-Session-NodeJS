import { defaultTokenEstimator } from "../context/token-estimator.js";
import type { IProvider } from "../provider/provider.js";
import type { IStorage } from "../storage/storage.js";
import type { ISessionRecallStore } from "../storage/session-recall-store-interface.js";
import type { SessionData, ToolSpec } from "../types/session.js";
import {
  DEFAULT_SESSION_RECALL_DEFAULTS,
  type ReferencedSessionInfo,
  type SessionRecallConfig,
  type SessionRecallContextResult,
  type SessionRecallEntry,
  type SessionRecallGetContextOptions,
  type SessionRecallPrefillOptions,
  type SessionRecallPrefillResult,
  type SessionRecallResult,
  type SessionRecallSearchOptions,
  type SessionRecallSourceTag,
  type SessionRecallStats,
  type SessionRecallSummaryConfig,
  type SessionRecallToolOptions,
  type SessionRecallToolsPair,
} from "../types/session-recall.js";
import type { RemoteKeywordExpander } from "../knowledge/keyword-expand-client.js";
import type { KnowledgeVectorSearchFn } from "../types/knowledge.js";
import {
  buildCompactSessionSnippet,
  buildDeterministicRecallEntry,
  computeSessionRecallScore,
  extractVisibleMessages,
  formatSessionIndexLine,
  isTrivialRecallQuery,
  truncateChars,
  truncateToTokenBudget,
} from "./session-recall-utils.js";

const RRF_K = 60;
const SESSION_VECTOR_SOURCE_ID = "__session_recall__";

const DEFAULT_SUMMARY_SYSTEM_PROMPT = [
  "You summarize a single chat session for compact cross-session recall.",
  "Output ONLY valid JSON matching: {\"summary\":\"...\",\"keywords\":[\"...\"]}.",
  "Rules:",
  "- Summarize ONLY this session's own new questions, decisions, facts, recommendations, or outcomes.",
  "- Do NOT copy quoted or referenced historical context from earlier sessions.",
  "- Keep `summary` concise (one sentence, same language as the user, <= 120 characters).",
  "- Provide 3-6 concise `keywords` (include key entity names, topics, and English pivot terms if helpful).",
].join("\n");

function parseJsonSummary(raw: string, maxSummaryLen: number, maxKeywords: number): {
  summary: string;
  keywords: string[];
} | null {
  if (!raw || !raw.trim()) return null;
  let candidate = raw.trim();
  const fenced = candidate.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidate = fenced[1].trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as {
      summary?: unknown;
      keywords?: unknown;
    };
    const summary =
      typeof parsed.summary === "string" ? truncateChars(parsed.summary, maxSummaryLen) : "";
    if (!summary) return null;
    const keywords = Array.isArray(parsed.keywords)
      ? Array.from(
          new Set(
            parsed.keywords
              .filter((k): k is string => typeof k === "string" && k.trim().length >= 2)
              .map((k) => k.trim().slice(0, 32))
          )
        ).slice(0, maxKeywords)
      : [];
    return { summary, keywords };
  } catch {
    return null;
  }
}

export interface SessionRecallServiceOptions extends SessionRecallConfig {
  storage: IStorage;
  store: ISessionRecallStore;
  /** Default provider reused for low-frequency async `recallSummary` generation. */
  provider?: IProvider;
  /** Optional isolated remote vector expander (`namespace: "${base}:sessions"`). */
  vectorExpander?: RemoteKeywordExpander;
}

/**
 * Generic, runtime-agnostic cross-session recall service.
 *
 * Design highlights:
 * - Zero LLM calls on the read path (FTS5 + optional isolated vector RRF + weighted scoring).
 * - Low-frequency, debounced, delta-gated async LLM `recallSummary` on the write path,
 *   with zero-cost local fallback for short sessions and `ContextManager.summary` reuse.
 * - Strict empty-session filtering, deduplication, and hard token budgets.
 * - Closure-bound `userId` on generated tools (never exposed in JSON schema).
 */
export class SessionRecallService {
  public readonly store: ISessionRecallStore;
  private readonly storage: IStorage;
  private readonly defaultProvider?: IProvider;
  private readonly vectorExpander?: RemoteKeywordExpander;
  private readonly vectorSearchFn?: KnowledgeVectorSearchFn;
  private readonly config: SessionRecallConfig;
  private readonly summaryCfg: Required<
    Pick<
      SessionRecallSummaryConfig,
      | "enabled"
      | "minTurns"
      | "minTotalChars"
      | "minNewTurns"
      | "cooldownMs"
      | "debounceMs"
      | "maxInputChars"
      | "maxOutputTokens"
      | "maxSummaryLength"
      | "maxKeywords"
    >
  > & { provider?: IProvider; customInstructions?: string };
  private readonly syncVectors: boolean;
  private readonly includeRecentChunk: boolean;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly latestData = new Map<string, SessionData>();

  constructor(options: SessionRecallServiceOptions) {
    this.storage = options.storage;
    this.store = options.store;
    this.defaultProvider = options.provider;
    this.config = options;

    const rawSum = options.summary;
    const sumObj: SessionRecallSummaryConfig =
      rawSum && typeof rawSum === "object" ? rawSum : {};
    const dSum = DEFAULT_SESSION_RECALL_DEFAULTS.summary;
    this.summaryCfg = {
      enabled: rawSum === false ? false : (sumObj.enabled ?? dSum.enabled),
      provider: sumObj.provider,
      minTurns: Math.max(1, sumObj.minTurns ?? dSum.minTurns),
      minTotalChars: Math.max(50, sumObj.minTotalChars ?? dSum.minTotalChars),
      minNewTurns: Math.max(1, sumObj.minNewTurns ?? dSum.minNewTurns),
      cooldownMs: Math.max(0, sumObj.cooldownMs ?? dSum.cooldownMs),
      debounceMs: Math.max(0, sumObj.debounceMs ?? dSum.debounceMs),
      maxInputChars: Math.max(400, sumObj.maxInputChars ?? dSum.maxInputChars),
      maxOutputTokens: Math.max(60, sumObj.maxOutputTokens ?? dSum.maxOutputTokens),
      maxSummaryLength: Math.max(40, sumObj.maxSummaryLength ?? dSum.maxSummaryLength),
      maxKeywords: Math.max(1, sumObj.maxKeywords ?? dSum.maxKeywords),
      customInstructions: sumObj.customInstructions,
    };

    const rawVec = options.vector;
    const vecObj = rawVec && typeof rawVec === "object" ? rawVec : {};
    const vecEnabled = rawVec !== false && vecObj.enabled !== false;
    this.vectorExpander = vecEnabled ? options.vectorExpander : undefined;
    this.vectorSearchFn = vecEnabled
      ? (vecObj.vectorSearch ?? this.vectorExpander?.vectorSearch)
      : undefined;
    this.syncVectors =
      Boolean(this.vectorExpander) && (vecObj.syncVectors ?? true);
    this.includeRecentChunk = vecObj.includeRecentChunk ?? true;
  }

  private get channelMetadataKey(): string {
    return (
      this.config.scoring?.channelMetadataKey ??
      DEFAULT_SESSION_RECALL_DEFAULTS.scoring.channelMetadataKey
    );
  }

  private get minMeaningfulUserChars(): number {
    return (
      this.config.minMeaningfulUserChars ??
      DEFAULT_SESSION_RECALL_DEFAULTS.minMeaningfulUserChars
    );
  }

  private makeKey(userId: string, sessionId: string): string {
    return `${userId}\0${sessionId}`;
  }

  private reportError(
    stage: "index" | "summary" | "vector_sync" | "search" | "delete" | "read_context",
    error: unknown,
    userId?: string,
    sessionId?: string
  ): void {
    try {
      this.config.hooks?.onError?.({ stage, userId, sessionId, error });
    } catch {
      // fail-open
    }
    this.config.logger?.warn?.(`SessionRecall error [stage=${stage}]`, {
      userId,
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  /**
   * Immediately updates the zero-cost local recall index / FTS5 entry for a session,
   * then schedules debounced & delta-gated background summary / vector sync.
   * Never throws and never mutates `ai_sessions.version`.
   */
  onSessionUpdated(data: SessionData): void {
    try {
      const prev = this.store.get(data.userId, data.sessionId);
      const entry = buildDeterministicRecallEntry(data, {
        previous: prev,
        channelMetadataKey: this.channelMetadataKey,
        minMeaningfulUserChars: this.minMeaningfulUserChars,
        maxKeywords: this.summaryCfg.maxKeywords,
      });
      this.store.upsert(entry);

      if (!entry.meaningful) {
        return;
      }

      const key = this.makeKey(data.userId, data.sessionId);
      this.latestData.set(key, data);

      const needsSummary = this.shouldGenerateLlmSummary(entry, data, false);
      const needsVector = this.syncVectors && entry.vectorHash !== entry.contentHash;
      if (!needsSummary && !needsVector) {
        return;
      }

      // First-time vector sync is zero-LLM-token and fast: run immediately so brand-new
      // sessions are searchable cross-lingually within seconds, while LLM recallSummary
      // stays strictly debounced & delta-gated.
      if (needsVector && !entry.vectorHash) {
        const vecPromise = this.syncSessionVectors(data, entry)
          .catch((err) => this.reportError("vector_sync", err, data.userId, data.sessionId))
          .finally(() => {
            this.inflight.delete(vecPromise);
          });
        this.inflight.add(vecPromise);
        if (!needsSummary) {
          return;
        }
      }

      const existingTimer = this.timers.get(key);
      if (existingTimer) clearTimeout(existingTimer);

      const delay = needsSummary ? this.summaryCfg.debounceMs : Math.min(this.summaryCfg.debounceMs, 1000);
      if (delay <= 0) {
        this.scheduleBackgroundJob(key);
      } else {
        const timer = setTimeout(() => {
          this.timers.delete(key);
          this.scheduleBackgroundJob(key);
        }, delay);
        if (typeof timer.unref === "function") timer.unref();
        this.timers.set(key, timer);
      }
    } catch (err) {
      this.reportError("index", err, data?.userId, data?.sessionId);
    }
  }

  private scheduleBackgroundJob(key: string): void {
    const data = this.latestData.get(key);
    this.latestData.delete(key);
    if (!data) return;
    const p = this.processBackgroundUpdate(data, false)
      .catch((err) => this.reportError("summary", err, data.userId, data.sessionId))
      .finally(() => {
        this.inflight.delete(p);
      });
    this.inflight.add(p);
  }

  private shouldGenerateLlmSummary(
    entry: SessionRecallEntry,
    data: SessionData,
    force: boolean
  ): boolean {
    if (!this.summaryCfg.enabled) return false;
    const provider = this.summaryCfg.provider ?? this.defaultProvider;
    if (!provider) return false;
    if (!entry.meaningful) return false;

    // Short sessions never spend LLM tokens — local fallback is already shorter than a summary.
    if (!force) {
      if (entry.turnCount < this.summaryCfg.minTurns) return false;
      if (entry.totalVisibleChars < this.summaryCfg.minTotalChars) return false;
    }

    // Reuse ContextManager's summary if already present and we have no newer LLM summary beyond it.
    if (!force && typeof data.summary === "string" && data.summary.trim() && entry.summarySource === "context_summary") {
      if (entry.turnCount - entry.summaryTurnCount < this.summaryCfg.minNewTurns) {
        return false;
      }
    }

    if (!force && entry.summarySource === "llm") {
      const newTurns = entry.turnCount - entry.summaryTurnCount;
      const elapsed = Date.now() - entry.summaryUpdatedAt;
      if (newTurns < this.summaryCfg.minNewTurns || elapsed < this.summaryCfg.cooldownMs) {
        return false;
      }
    }

    return true;
  }

  /**
   * Explicitly indexes a session (and optionally forces an LLM summary refresh).
   */
  async indexSession(
    data: SessionData,
    options?: { forceSummary?: boolean; forceVector?: boolean }
  ): Promise<SessionRecallEntry> {
    const prev = this.store.get(data.userId, data.sessionId);
    const entry = buildDeterministicRecallEntry(data, {
      previous: prev,
      channelMetadataKey: this.channelMetadataKey,
      minMeaningfulUserChars: this.minMeaningfulUserChars,
      maxKeywords: this.summaryCfg.maxKeywords,
    });
    this.store.upsert(entry);
    if (!entry.meaningful) return entry;

    await this.processBackgroundUpdate(data, Boolean(options?.forceSummary), Boolean(options?.forceVector));
    return this.store.get(data.userId, data.sessionId) ?? entry;
  }

  private async processBackgroundUpdate(
    data: SessionData,
    forceSummary: boolean,
    forceVector = false
  ): Promise<void> {
    const startedAt = Date.now();
    let entry = this.store.get(data.userId, data.sessionId);
    if (!entry) {
      entry = buildDeterministicRecallEntry(data, {
        channelMetadataKey: this.channelMetadataKey,
        minMeaningfulUserChars: this.minMeaningfulUserChars,
        maxKeywords: this.summaryCfg.maxKeywords,
      });
      this.store.upsert(entry);
    }
    if (!entry.meaningful) return;

    if (this.shouldGenerateLlmSummary(entry, data, forceSummary)) {
      const updated = await this.generateLlmSummary(data, entry, startedAt);
      if (updated) {
        entry = updated;
        this.store.upsert(entry);
      }
    }

    if (this.syncVectors && (forceVector || entry.vectorHash !== entry.contentHash)) {
      await this.syncSessionVectors(data, entry);
    }
  }

  private async generateLlmSummary(
    data: SessionData,
    entry: SessionRecallEntry,
    startedAt: number
  ): Promise<SessionRecallEntry | null> {
    const provider = this.summaryCfg.provider ?? this.defaultProvider;
    if (!provider) return null;

    const visible = extractVisibleMessages(data.messages ?? []);
    if (visible.length === 0) return null;

    // Incremental prompt: prior summary + only newer turns, hard-capped to `maxInputChars`.
    const tailCount = entry.summarySource === "llm" ? Math.min(visible.length, this.summaryCfg.minNewTurns * 2 + 2) : visible.length;
    const snippetTurns = visible
      .slice(-tailCount)
      .map((m) => `${m.role === "user" ? "U" : "A"}: ${truncateChars(m.text, 350)}`)
      .join("\n");

    const promptParts: string[] = [];
    if (entry.summarySource === "llm" && entry.summary) {
      promptParts.push(`Previous summary: ${entry.summary}`);
      promptParts.push(`Recent new turns:\n${snippetTurns}`);
    } else {
      promptParts.push(`Conversation:\n${snippetTurns}`);
    }
    const rawUserPrompt = promptParts.join("\n\n");
    const boundedPrompt =
      rawUserPrompt.length <= this.summaryCfg.maxInputChars
        ? rawUserPrompt
        : `${rawUserPrompt.slice(0, this.summaryCfg.maxInputChars - 1)}…`;

    const system = this.summaryCfg.customInstructions
      ? `${DEFAULT_SUMMARY_SYSTEM_PROMPT}\n${this.summaryCfg.customInstructions}`
      : DEFAULT_SUMMARY_SYSTEM_PROMPT;

    try {
      const resp = await provider.chat({
        system,
        messages: [{ role: "user", content: boundedPrompt }],
        maxTokens: this.summaryCfg.maxOutputTokens,
        temperature: 0,
        reasoning: false,
        customOptions: { noCache: true },
      });
      const parsed = parseJsonSummary(
        resp.content ?? "",
        this.summaryCfg.maxSummaryLength,
        this.summaryCfg.maxKeywords
      );
      if (!parsed) {
        this.config.hooks?.onSummaryGenerated?.({
          userId: entry.userId,
          sessionId: entry.sessionId,
          source: "skipped",
          reason: "invalid_json",
          turnCount: entry.turnCount,
          durationMs: Date.now() - startedAt,
        });
        return null;
      }

      const next: SessionRecallEntry = {
        ...entry,
        summary: parsed.summary,
        summarySource: "llm",
        keywords: parsed.keywords.length > 0 ? parsed.keywords : entry.keywords,
        summaryTurnCount: entry.turnCount,
        summaryUpdatedAt: Date.now(),
        // Force vector refresh so embeddings pick up the new high-signal summary.
        vectorHash: "",
      };
      this.config.hooks?.onSummaryGenerated?.({
        userId: entry.userId,
        sessionId: entry.sessionId,
        source: "llm",
        turnCount: entry.turnCount,
        durationMs: Date.now() - startedAt,
      });
      return next;
    } catch (err) {
      this.reportError("summary", err, entry.userId, entry.sessionId);
      return null;
    }
  }

  private async syncSessionVectors(data: SessionData, entry: SessionRecallEntry): Promise<void> {
    if (!this.vectorExpander) return;
    try {
      const headerChunkText = [
        entry.title ? `Title: ${entry.title}` : "",
        entry.summary ? `Summary: ${entry.summary}` : "",
        entry.keywords.length > 0 ? `Keywords: ${entry.keywords.join(", ")}` : "",
        entry.firstUserText ? `First question: ${entry.firstUserText}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      const chunks = [
        {
          heading: entry.title || entry.sessionId,
          content: headerChunkText,
          tokens: defaultTokenEstimator(headerChunkText),
        },
      ];

      if (this.includeRecentChunk && entry.turnCount >= 2) {
        const recentVisible = extractVisibleMessages(data.messages ?? []).slice(-6);
        const recentText = recentVisible
          .map((m) => `${m.role === "user" ? "U" : "A"}: ${truncateChars(m.text, 240)}`)
          .join("\n");
        if (recentText && recentText !== headerChunkText) {
          chunks.push({
            heading: `${entry.title || entry.sessionId} (recent)`,
            content: recentText,
            tokens: defaultTokenEstimator(recentText),
          });
        }
      }

      const vectorTags = entry.channel ? ["sessions", entry.channel] : ["sessions"];
      const upserted = await this.vectorExpander.upsertKbChunks({
        pool: "tag",
        sourceId: SESSION_VECTOR_SOURCE_ID,
        docId: entry.sessionId,
        scope: `user:${entry.userId}`,
        tags: vectorTags,
        chunks,
      });

      if (upserted > 0) {
        this.store.upsert({ ...entry, vectorHash: entry.contentHash });
      }
    } catch (err) {
      this.reportError("vector_sync", err, entry.userId, entry.sessionId);
    }
  }

  /** Removes a session from the recall store and remote vector index (fail-open). */
  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    const key = this.makeKey(userId, sessionId);
    const timer = this.timers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(key);
    }
    this.latestData.delete(key);

    const deleted = this.store.delete(userId, sessionId);
    if (this.vectorExpander) {
      await this.vectorExpander
        .deleteKbChunks({
          pool: "tag",
          sourceId: SESSION_VECTOR_SOURCE_ID,
          docId: sessionId,
          scope: `user:${userId}`,
        })
        .catch((err) => this.reportError("delete", err, userId, sessionId));
    }
    return deleted;
  }

  /** Backfills recall entries from `storage.listSessionSummaries`/`listSessions` when index is cold. */
  async backfillUser(userId: string, maxSessions = 50): Promise<number> {
    let added = 0;
    const sessions = await this.storage.listSessions(userId, {
      limit: maxSessions,
      sortBy: "updatedAt",
      sortOrder: "desc",
    });
    for (const s of sessions) {
      if (this.store.get(userId, s.sessionId)) continue;
      const entry = buildDeterministicRecallEntry(s, {
        channelMetadataKey: this.channelMetadataKey,
        minMeaningfulUserChars: this.minMeaningfulUserChars,
        maxKeywords: this.summaryCfg.maxKeywords,
      });
      this.store.upsert(entry);
      if (entry.meaningful) added += 1;
    }
    return added;
  }

  async search(
    userId: string,
    options: SessionRecallSearchOptions = {}
  ): Promise<SessionRecallResult[]> {
    const startedAt = Date.now();
    const limit = Math.max(1, Math.min(20, options.limit ?? 5));
    const query = options.query?.trim() ?? "";
    const mode: "query" | "recent" = isTrivialRecallQuery(query) ? "recent" : "query";
    const filter = {
      userId,
      after: options.after,
      before: options.before,
      excludeSessionIds: options.excludeSessionIds,
      channels: options.channels,
      excludeChannels: options.excludeChannels,
      excludeEmpty: options.excludeEmpty ?? true,
    };

    const now = Date.now();
    let results: SessionRecallResult[] = [];
    let usedVector = false;

    try {
      if (mode === "recent") {
        const candidates = this.store.list({ ...filter, limit: Math.max(limit * 4, 25) });
        results = candidates
          .map((entry) => {
            const scored = computeSessionRecallScore({
              entry,
              relevanceScore: 0,
              mode: "recent",
              now,
              scoring: this.config.scoring,
              channelWeightsOverride: options.channelWeights,
              scoreBoost: options.scoreBoost,
            });
            return {
              entry,
              ...scored,
              source: "recent" as const,
            };
          })
          .sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt)
          .slice(0, limit);
      } else {
        const ftsPoolLimit = Math.max(limit * 4, 20);
        const ftsHits = this.store.searchFts(query, filter, ftsPoolLimit);
        const ftsMap = new Map<string, { entry: SessionRecallEntry; rank: number; rawScore: number }>();
        ftsHits.forEach((h, idx) => {
          ftsMap.set(h.entry.sessionId, { entry: h.entry, rank: idx + 1, rawScore: h.rawScore });
        });

        const vecMap = new Map<string, { entry: SessionRecallEntry; rank: number; sim: number }>();
        if (this.vectorSearchFn && !options.skipVector) {
          try {
            const vecChunks = await this.vectorSearchFn(query, ftsPoolLimit, {
              pool: "tag",
              scopes: [{ scope: `user:${userId}`, tag: "sessions" }],
            });
            if (vecChunks.length > 0) {
              usedVector = true;
              const bestByDoc = new Map<string, number>();
              for (const c of vecChunks) {
                if (!c.docId) continue;
                const rawScore = (c as unknown as { score?: unknown }).score;
                const scoreVal = typeof rawScore === "number" ? rawScore : 0.65;
                const cur = bestByDoc.get(c.docId) ?? 0;
                if (scoreVal > cur) bestByDoc.set(c.docId, scoreVal);
              }
              const ordered = Array.from(bestByDoc.entries()).sort((a, b) => b[1] - a[1]);
              ordered.forEach(([docId, sim], idx) => {
                if (options.excludeSessionIds?.includes(docId)) return;
                const entry = this.store.get(userId, docId);
                if (!entry) return;
                if (filter.excludeEmpty !== false && !entry.meaningful) return;
                if (filter.after !== undefined && entry.updatedAt < filter.after) return;
                if (filter.before !== undefined && entry.updatedAt > filter.before) return;
                if (filter.channels?.length && (!entry.channel || !filter.channels.includes(entry.channel))) return;
                if (filter.excludeChannels?.length && entry.channel && filter.excludeChannels.includes(entry.channel)) return;
                vecMap.set(docId, { entry, rank: idx + 1, sim });
              });
            }
          } catch (err) {
            this.reportError("vector_sync", err, userId);
          }
        }

        const candidateIds = new Set<string>([...ftsMap.keys(), ...vecMap.keys()]);
        const maxFtsRaw = Math.max(1, ...Array.from(ftsMap.values()).map((h) => h.rawScore));
        const minScore = options.minScore ?? this.config.minScore ?? DEFAULT_SESSION_RECALL_DEFAULTS.minScore;

        for (const sid of candidateIds) {
          const ftsHit = ftsMap.get(sid);
          const vecHit = vecMap.get(sid);
          const entry = ftsHit?.entry ?? vecHit!.entry;

          // Combine normalized relevance with RRF signal when both lexical and vector exist.
          const lexNorm = ftsHit ? Math.min(1, ftsHit.rawScore / maxFtsRaw) : 0;
          const vecNorm = vecHit ? Math.max(0, Math.min(1, vecHit.sim)) : 0;
          let relevanceScore: number;
          if (ftsHit && vecHit) {
            const rrf = (1 / (RRF_K + ftsHit.rank) + 1 / (RRF_K + vecHit.rank)) / (2 / (RRF_K + 1));
            relevanceScore = Math.min(1, Math.max(lexNorm * 0.5 + vecNorm * 0.5, rrf));
          } else if (vecHit) {
            relevanceScore = vecNorm;
          } else {
            relevanceScore = lexNorm;
          }

          const scored = computeSessionRecallScore({
            entry,
            relevanceScore,
            mode: "query",
            now,
            scoring: this.config.scoring,
            channelWeightsOverride: options.channelWeights,
            scoreBoost: options.scoreBoost,
          });
          if (scored.score < minScore) continue;
          results.push({
            entry,
            ...scored,
            source: "semantic",
          });
        }

        results.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);
        results = results.slice(0, limit);
      }
    } catch (err) {
      this.reportError("search", err, userId);
    }

    this.config.hooks?.onSearch?.({
      userId,
      query,
      mode,
      resultCount: results.length,
      usedVector,
      durationMs: Date.now() - startedAt,
    });
    return results;
  }

  async getContext(
    userId: string,
    sessionId: string,
    options: SessionRecallGetContextOptions = {}
  ): Promise<SessionRecallContextResult | null> {
    if (!userId || !sessionId) return null;
    try {
      const data = await this.storage.loadSession(userId, sessionId);
      if (!data) return null;
      const entry =
        this.store.get(userId, sessionId) ??
        buildDeterministicRecallEntry(data, {
          channelMetadataKey: this.channelMetadataKey,
          minMeaningfulUserChars: this.minMeaningfulUserChars,
          maxKeywords: this.summaryCfg.maxKeywords,
        });
      const maxTokens = Math.min(
        options.maxTokens ?? this.config.maxContextTokens ?? DEFAULT_SESSION_RECALL_DEFAULTS.maxContextTokens,
        this.config.maxContextTokens ?? DEFAULT_SESSION_RECALL_DEFAULTS.maxContextTokens
      );
      const snippet = buildCompactSessionSnippet(data.messages ?? [], entry, {
        query: options.query,
        maxTokens,
        recentMessages: options.recentMessages,
      });
      return {
        userId: entry.userId,
        sessionId: entry.sessionId,
        title: entry.title,
        summary: entry.summary,
        summarySource: entry.summarySource,
        channel: entry.channel,
        pinned: entry.pinned,
        turnCount: entry.turnCount,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        context: snippet.text,
        tokens: snippet.tokens,
        truncated: snippet.truncated,
      };
    } catch (err) {
      this.reportError("read_context", err, userId, sessionId);
      return null;
    }
  }

  /**
   * Builds a deduplicated, tagged, strictly token-bounded prefill block combining:
   * 1. Explicit `relatedSessionIds` (body prefill)
   * 2. High-confidence semantic hits (body prefill only when `score >= highConfidenceThreshold`)
   * 3. Compact recent/semantic index cards (no body text)
   */
  async buildPrefillContext(
    userId: string,
    query: string,
    options: SessionRecallPrefillOptions = {}
  ): Promise<SessionRecallPrefillResult> {
    const maxIndexItems = Math.max(
      0,
      options.maxIndexItems ?? this.config.maxIndexItems ?? DEFAULT_SESSION_RECALL_DEFAULTS.maxIndexItems
    );
    const maxIndexTokens = Math.max(
      0,
      options.maxIndexTokens ?? this.config.maxIndexTokens ?? DEFAULT_SESSION_RECALL_DEFAULTS.maxIndexTokens
    );
    const maxPrefillSessions = Math.max(
      0,
      options.maxPrefillSessions ?? this.config.maxPrefillSessions ?? DEFAULT_SESSION_RECALL_DEFAULTS.maxPrefillSessions
    );
    const maxPrefillTokens = Math.max(
      0,
      options.maxPrefillTokens ?? this.config.maxPrefillTokens ?? DEFAULT_SESSION_RECALL_DEFAULTS.maxPrefillTokens
    );
    const highConf =
      options.highConfidenceThreshold ??
      this.config.highConfidenceThreshold ??
      DEFAULT_SESSION_RECALL_DEFAULTS.highConfidenceThreshold;
    const excludeSet = new Set(options.excludeSessionIds ?? []);
    const now = Date.now();

    const referenced: ReferencedSessionInfo[] = [];
    const seenIds = new Set<string>();
    const prefillBlocks: string[] = [];
    let usedPrefillTokens = 0;
    const loadedBodyIds = new Set<string>();

    const tryAddPrefillBody = async (
      entry: SessionRecallEntry,
      source: SessionRecallSourceTag,
      score: number
    ) => {
      if (loadedBodyIds.size >= maxPrefillSessions || maxPrefillTokens <= 0) return;
      if (usedPrefillTokens >= maxPrefillTokens) return;
      const remaining = maxPrefillTokens - usedPrefillTokens;
      if (remaining < 80) return;

      const ctx = await this.getContext(userId, entry.sessionId, {
        query,
        maxTokens: Math.min(remaining, Math.floor(maxPrefillTokens / Math.max(1, maxPrefillSessions)) + 120),
        recentMessages: 4,
      });
      if (!ctx || !ctx.context) return;

      const block = `<session id="${entry.sessionId}" source="${source}"${entry.channel ? ` channel="${entry.channel}"` : ""}>\n${ctx.context}\n</session>`;
      const blockTokens = defaultTokenEstimator(block);
      const bounded =
        usedPrefillTokens + blockTokens > maxPrefillTokens
          ? truncateToTokenBudget(block, maxPrefillTokens - usedPrefillTokens)
          : block;
      if (!bounded) return;

      prefillBlocks.push(bounded);
      usedPrefillTokens += defaultTokenEstimator(bounded);
      loadedBodyIds.add(entry.sessionId);
      seenIds.add(entry.sessionId);
      referenced.push({
        sessionId: entry.sessionId,
        title: entry.title,
        source,
        channel: entry.channel,
        pinned: entry.pinned,
        score,
        loadedBody: true,
      });
    };

    // 1. Explicit caller-supplied relatedSessionIds (always highest priority, strictly scoped to userId).
    for (const rawId of options.relatedSessionIds ?? []) {
      const sid = rawId?.trim();
      if (!sid || excludeSet.has(sid) || seenIds.has(sid)) continue;
      let entry = this.store.get(userId, sid);
      if (!entry) {
        const loaded = await this.storage.loadSession(userId, sid);
        if (!loaded) continue;
        entry = buildDeterministicRecallEntry(loaded, {
          channelMetadataKey: this.channelMetadataKey,
          minMeaningfulUserChars: this.minMeaningfulUserChars,
          maxKeywords: this.summaryCfg.maxKeywords,
        });
        this.store.upsert(entry);
      }
      if (!entry.meaningful) continue;
      await tryAddPrefillBody(entry, "explicit", 1.0);
    }

    // 2. Semantic search (when query is non-trivial).
    const semanticHits = !isTrivialRecallQuery(query)
      ? await this.search(userId, {
          query,
          limit: Math.max(maxIndexItems, 5),
          excludeSessionIds: Array.from(excludeSet),
          channels: options.channels,
          channelWeights: options.channelWeights,
          minScore: options.minScore,
          skipVector: options.skipVector,
        })
      : [];

    for (const hit of semanticHits) {
      if (loadedBodyIds.size >= maxPrefillSessions) break;
      if (seenIds.has(hit.entry.sessionId)) continue;
      if (hit.score >= highConf) {
        await tryAddPrefillBody(hit.entry, "semantic", hit.score);
      }
    }

    // 3. Build compact deduplicated index cards (explicit/loaded + semantic + recent).
    const indexLines: string[] = [];
    let usedIndexTokens = 0;

    const pushIndexLine = (entry: SessionRecallEntry, source: SessionRecallSourceTag, score: number, loadedBody: boolean) => {
      if (indexLines.length >= maxIndexItems || maxIndexTokens <= 0) return;
      const line = formatSessionIndexLine(entry, source, { loadedBody, now });
      const lineTokens = defaultTokenEstimator(`${line}\n`);
      if (usedIndexTokens + lineTokens > maxIndexTokens) return;
      indexLines.push(line);
      usedIndexTokens += lineTokens;
      if (!loadedBody) {
        referenced.push({
          sessionId: entry.sessionId,
          title: entry.title,
          source,
          channel: entry.channel,
          pinned: entry.pinned,
          score,
          loadedBody: false,
        });
      }
    };

    // Include already-loaded entries as concise markers so the model knows what is prefilled.
    for (const ref of referenced.filter((r) => r.loadedBody)) {
      const entry = this.store.get(userId, ref.sessionId);
      if (entry) pushIndexLine(entry, ref.source, ref.score, true);
    }

    for (const hit of semanticHits) {
      if (seenIds.has(hit.entry.sessionId)) continue;
      seenIds.add(hit.entry.sessionId);
      pushIndexLine(hit.entry, "semantic", hit.score, false);
    }

    if (indexLines.length < maxIndexItems) {
      const recentHits = await this.search(userId, {
        limit: maxIndexItems + seenIds.size + 2,
        excludeSessionIds: [...Array.from(excludeSet), ...Array.from(seenIds)],
        channels: options.channels,
        channelWeights: options.channelWeights,
      });
      for (const hit of recentHits) {
        if (seenIds.has(hit.entry.sessionId)) continue;
        seenIds.add(hit.entry.sessionId);
        pushIndexLine(hit.entry, "recent", hit.score, false);
      }
    }

    const indexBlock =
      indexLines.length > 0
        ? `<session_recall_index>\n${indexLines.join("\n")}\n</session_recall_index>`
        : "";
    const prefillBlock =
      prefillBlocks.length > 0
        ? `<session_recall_prefill>\n${prefillBlocks.join("\n")}\n</session_recall_prefill>`
        : "";
    const combinedContext = [indexBlock, prefillBlock].filter(Boolean).join("\n\n");

    return {
      indexBlock,
      prefillBlock,
      combinedContext,
      indexTokens: indexBlock ? defaultTokenEstimator(indexBlock) : 0,
      prefillTokens: prefillBlock ? defaultTokenEstimator(prefillBlock) : 0,
      referenced,
    };
  }

  /**
   * Creates two read-only, closure-scoped session recall tools (`search_sessions` and `read_session_context`).
   * `userId` is strictly bound inside the closure and never exposed in the LLM JSON schema.
   */
  createTools(options: SessionRecallToolOptions): SessionRecallToolsPair {
    const boundUserId = options.userId;
    const excludeIds = options.excludeSessionIds ?? [];
    const searchToolName = options.searchToolName ?? "search_sessions";
    const readToolName = options.readToolName ?? "read_session_context";
    const defaultLimit = Math.max(1, Math.min(10, options.defaultLimit ?? 5));
    const maxContextTokens =
      options.maxContextTokens ??
      this.config.maxContextTokens ??
      DEFAULT_SESSION_RECALL_DEFAULTS.maxContextTokens;

    const searchTool: ToolSpec = {
      name: searchToolName,
      description:
        "Search this user's past conversation sessions by topic keywords or list recent sessions when query is omitted. Returns compact summaries and IDs only; call " +
        readToolName +
        " only when you need detailed turns from a specific session.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Topic keywords to search across past sessions. Omit to list the most recent meaningful sessions.",
          },
          limit: {
            type: "number",
            description: `Maximum number of sessions to return (1-10, default ${defaultLimit}).`,
          },
          after: {
            type: "number",
            description: "Optional lower bound timestamp (epoch ms) on session updatedAt.",
          },
          before: {
            type: "number",
            description: "Optional upper bound timestamp (epoch ms) on session updatedAt.",
          },
        },
      },
      execute: async (args) => {
        const query = typeof args.query === "string" ? args.query.trim() : undefined;
        const limitRaw = typeof args.limit === "number" ? Math.floor(args.limit) : defaultLimit;
        const limit = Math.max(1, Math.min(10, limitRaw));
        const after = typeof args.after === "number" && Number.isFinite(args.after) ? args.after : undefined;
        const before = typeof args.before === "number" && Number.isFinite(args.before) ? args.before : undefined;

        const hits = await this.search(boundUserId, {
          query,
          limit,
          after,
          before,
          excludeSessionIds: excludeIds,
          channels: options.channels,
          channelWeights: options.channelWeights,
        });
        return {
          mode: isTrivialRecallQuery(query) ? "recent" : "query",
          sessions: hits.map((h) => ({
            sessionId: h.entry.sessionId,
            title: h.entry.title,
            summary: h.entry.summary,
            source: h.source,
            ...(h.entry.channel ? { channel: h.entry.channel } : {}),
            pinned: h.entry.pinned,
            turnCount: h.entry.turnCount,
            updatedAt: h.entry.updatedAt,
            score: Number(h.score.toFixed(3)),
          })),
        };
      },
    };

    const readTool: ToolSpec = {
      name: readToolName,
      description:
        "Read a compact, token-bounded context excerpt (summary plus relevant/recent turns) from one specific past session owned by the current user.",
      parameters: {
        type: "object",
        properties: {
          sessionId: {
            type: "string",
            description: "Exact sessionId returned by search_sessions or shown in <session_recall_index>.",
          },
          query: {
            type: "string",
            description: "Optional focus query to prioritize matching turns within that session.",
          },
          maxTokens: {
            type: "number",
            description: `Optional token cap (up to ${maxContextTokens}).`,
          },
        },
        required: ["sessionId"],
      },
      execute: async (args) => {
        const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
        if (!sessionId) {
          return { error: "sessionId is required" };
        }
        if (excludeIds.includes(sessionId)) {
          return { error: "Cannot read excluded/current session" };
        }
        const query = typeof args.query === "string" ? args.query.trim() : undefined;
        const requestedTokens =
          typeof args.maxTokens === "number" && Number.isFinite(args.maxTokens)
            ? Math.max(120, Math.min(maxContextTokens, Math.floor(args.maxTokens)))
            : maxContextTokens;

        const ctx = await this.getContext(boundUserId, sessionId, {
          query,
          maxTokens: requestedTokens,
        });
        if (!ctx) {
          return { error: "Session not found" };
        }
        return {
          sessionId: ctx.sessionId,
          title: ctx.title,
          summary: ctx.summary,
          ...(ctx.channel ? { channel: ctx.channel } : {}),
          turnCount: ctx.turnCount,
          updatedAt: ctx.updatedAt,
          truncated: ctx.truncated,
          tokens: ctx.tokens,
          context: ctx.context,
        };
      },
    };

    return { searchTool, readTool, tools: [searchTool, readTool] };
  }

  /** Flushes all pending debounced and in-flight background summary/vector jobs. */
  async flush(): Promise<void> {
    const pendingKeys = Array.from(this.timers.keys());
    for (const key of pendingKeys) {
      const timer = this.timers.get(key);
      if (timer) clearTimeout(timer);
      this.timers.delete(key);
      this.scheduleBackgroundJob(key);
    }
    while (this.inflight.size > 0) {
      await Promise.allSettled(Array.from(this.inflight));
    }
  }

  cancelPendingTimers(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.latestData.clear();
  }

  getStats(): SessionRecallStats {
    const base = this.store.getStats();
    return {
      ...base,
      vectorEnabled: Boolean(this.vectorSearchFn),
      pendingSummaries: this.timers.size + this.inflight.size,
    };
  }

  close(): void {
    this.cancelPendingTimers();
    this.store.close();
  }
}
