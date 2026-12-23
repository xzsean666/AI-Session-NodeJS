import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultTokenEstimator } from "../context/token-estimator.js";
import type { IMemoryStorage } from "../storage/memory-storage-interface.js";
import { InvalidRequestError } from "../types/errors.js";
import {
  DEFAULT_MEMORY_DEFAULTS,
  type IMemoryExtractor,
  type MemoryCandidate,
  type MemoryConfig,
  type MemoryConsolidateOptions,
  type MemoryConsolidateResult,
  type MemoryEvent,
  type MemoryExportOptions,
  type MemoryExtractMode,
  type MemoryHooks,
  type MemoryKind,
  type MemoryListFilter,
  type MemoryRecord,
  type MemoryRecordPatch,
  type MemoryRetrievalOptions,
  type MemoryStats,
  type MemoryTagSummary,
  type ParsedScopedTag,
  type ScoredMemory,
} from "../types/memory.js";
import { AsyncMemoryExtractor, InlineMemoryExtractor, detectPromptInjection, stripNestedMarkers } from "./memory-extractor.js";
import { MemoryRetriever, formatRetrievedMemories } from "./memory-retriever.js";
import {
  computeKeywordJaccard,
  computeTextBigramOverlap,
  extractQueryKeywords,
  normalizeKeywords,
  normalizeTagName,
  parseScopedTag,
} from "./tag-utils.js";

/**
 * Computes a deterministic SHA-256 hash of normalized memory summary text.
 */
export function computeMemoryContentHash(summary: string): string {
  const normalized = summary.trim().toLowerCase().replace(/\s+/g, " ");
  return createHash("sha256").update(normalized).digest("hex");
}

function sanitizeFsSegment(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, "_");
  const isDotPath = !sanitized || sanitized === "." || sanitized === ".." || name === "." || name === "..";
  if (isDotPath || sanitized !== name) {
    const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
    const base = isDotPath ? "seg" : sanitized;
    return `${base}_${hash}`;
  }
  return sanitized;
}

/**
 * Central orchestrator for persistent memory lifecycle:
 * scoped ingestion, idempotency, L1 deduplication, L2 supersede chains,
 * bounded retrieval, pruning, partitioned consolidation, and optional Markdown mirroring.
 */
export class MemoryManager {
  public readonly storage: IMemoryStorage;
  public readonly retriever: MemoryRetriever;
  public readonly config: MemoryConfig;

  private readonly defaultInlineExtractor: InlineMemoryExtractor;
  private readonly defaultAsyncExtractor?: AsyncMemoryExtractor;
  private writeQueue: Promise<void> = Promise.resolve();
  private pendingExtractions = new Set<Promise<void>>();
  private mirrorTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(storage: IMemoryStorage, config: MemoryConfig = {}) {
    this.storage = storage;
    this.config = config;
    this.retriever = new MemoryRetriever(storage, config.retrieval, config.hooks);
    this.defaultInlineExtractor = new InlineMemoryExtractor({
      boundaryTags: config.boundaryTags,
    });

    if (config.extractProvider) {
      this.defaultAsyncExtractor = new AsyncMemoryExtractor({
        provider: config.extractProvider,
        model: config.extractModel,
        customExtractRules: config.customExtractRules,
        extractPrompt: config.extractPrompt,
      });
    }
  }

  /**
   * Initializes backing storage.
   */
  async init(): Promise<void> {
    await this.storage.init();
  }

  /**
   * Resolves the active extractor implementation for a given mode.
   */
  getExtractor(modeOverride?: MemoryExtractMode): IMemoryExtractor {
    if (this.config.extractor) {
      return this.config.extractor;
    }
    const mode = modeOverride ?? this.config.extractMode ?? DEFAULT_MEMORY_DEFAULTS.extractMode;
    if (mode === "async" && this.defaultAsyncExtractor) {
      return this.defaultAsyncExtractor;
    }
    return this.defaultInlineExtractor;
  }

  /**
   * Enqueues a write task onto the internal serial promise queue so concurrent
   * sessions never race during deduplication, pruning, or persistence.
   */
  enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Tracks an in-flight asynchronous memory extraction promise so `flush()` and
   * `AIClient.closeAsync()` can wait for background extraction tasks to complete safely.
   */
  trackExtraction(promise: Promise<void>): void {
    const tracked = Promise.resolve(promise)
      .catch(() => {})
      .finally(() => {
        this.pendingExtractions.delete(tracked);
      });
    this.pendingExtractions.add(tracked);
  }

  /**
   * Waits for all tracked background extractions, queued async memory writes, and mirror exports to settle.
   */
  async flush(): Promise<void> {
    while (this.pendingExtractions.size > 0) {
      await Promise.allSettled(Array.from(this.pendingExtractions));
      await this.writeQueue;
    }
    await this.writeQueue;
    while (this.pendingExtractions.size > 0) {
      await Promise.allSettled(Array.from(this.pendingExtractions));
      await this.writeQueue;
    }
    if (this.mirrorTimers.size > 0) {
      const pending = Array.from(this.mirrorTimers.keys());
      for (const key of pending) {
        const timer = this.mirrorTimers.get(key);
        if (timer) clearTimeout(timer);
        this.mirrorTimers.delete(key);
        const [scope, tag] = key.split("\0");
        await this.writeMirrorFile(scope, tag);
      }
    }
  }

  private safeReportError(
    stage: Parameters<NonNullable<MemoryHooks["onMemoryError"]>>[0]["stage"],
    error: unknown,
    detail?: string,
    hooks?: MemoryHooks
  ): void {
    const targetHooks = hooks ?? this.config.hooks;
    try {
      targetHooks?.onMemoryError?.({ stage, error, detail });
    } catch {
      // fail-open
    }
  }

  /**
   * Schedules a debounced one-way Markdown mirror export for `(scope, tag)`.
   * Disabled by default unless `config.retention.mirrorDir` is explicitly set.
   */
  private scheduleMirror(scope: string, tag: string): void {
    const mirrorDir = this.config.retention?.mirrorDir;
    if (!mirrorDir || this.closed) return;
    const key = `${scope}\0${tag}`;
    const existing = this.mirrorTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.mirrorTimers.delete(key);
      this.writeMirrorFile(scope, tag).catch(() => {});
    }, 150);
    this.mirrorTimers.set(key, timer);
  }

  private async writeMirrorFile(scope: string, tag: string): Promise<void> {
    const mirrorDir = this.config.retention?.mirrorDir;
    if (!mirrorDir) return;
    try {
      const resolvedRoot = path.resolve(mirrorDir);
      const dir = path.resolve(resolvedRoot, sanitizeFsSegment(scope));
      const filePath = path.resolve(dir, `${sanitizeFsSegment(tag)}.md`);
      if (!dir.startsWith(resolvedRoot + path.sep) || !filePath.startsWith(dir + path.sep)) {
        this.safeReportError("mirror", new InvalidRequestError("Mirror path escapes mirrorDir"), `${scope}:${tag}`);
        return;
      }

      const content = await this.export({
        scope,
        tags: [tag],
        format: "markdown",
      });
      await fs.promises.mkdir(dir, { recursive: true });

      try {
        const stat = await fs.promises.lstat(filePath);
        if (stat.isSymbolicLink()) {
          this.safeReportError(
            "mirror",
            new InvalidRequestError(`Refusing to overwrite symbolic link: ${filePath}`),
            `${scope}:${tag}`
          );
          return;
        }
      } catch (err: any) {
        if (err?.code !== "ENOENT") {
          throw err;
        }
      }

      await fs.promises.writeFile(filePath, content, "utf8");
    } catch (err) {
      this.safeReportError("mirror", err, `Failed mirroring ${scope}:${tag}`);
    }
  }

  /**
   * Ingests a validated memory candidate inside the serial write queue.
   *
   * Key invariants:
   * - Strict per-scope isolation: if tags span multiple scopes, writes one independent record per scope.
   * - Idempotent on `(scope, sourceMsgId, contentHash)`.
   * - L1 zero-cost dedup (exact contentHash or high Jaccard + text bigram overlap).
   * - Optional L2 `supersede` evolution chain when `enableConflictResolution` is enabled.
   * - Auto-prunes tags exceeding `maxEntriesPerTag` while protecting `pinned` records.
   */
  async ingest(
    candidate: MemoryCandidate,
    options?: {
      allowSharedWrite?: boolean;
      enableConflictResolution?: boolean;
      maxEntriesPerTag?: number;
      dedupJaccardThreshold?: number;
      hooks?: MemoryHooks;
    }
  ): Promise<MemoryRecord[]> {
    return this.enqueueWrite(async () => {
      const tags = candidate.tags ?? [];
      if (tags.length === 0) return [];

      const allowSharedWrite =
        options?.allowSharedWrite ??
        this.config.security?.allowSharedWrite ??
        DEFAULT_MEMORY_DEFAULTS.allowSharedWrite;

      const dedupThreshold =
        options?.dedupJaccardThreshold ??
        this.config.retention?.dedupJaccardThreshold ??
        DEFAULT_MEMORY_DEFAULTS.dedupJaccardThreshold;

      const enableConflictResolution =
        options?.enableConflictResolution ??
        this.config.retention?.enableConflictResolution ??
        DEFAULT_MEMORY_DEFAULTS.enableConflictResolution;

      const maxEntriesPerTag =
        options?.maxEntriesPerTag ??
        this.config.retention?.maxEntriesPerTag ??
        DEFAULT_MEMORY_DEFAULTS.maxEntriesPerTag;

      // Group strictly by scope; deny shared writes if unauthorized
      const byScope = new Map<string, ParsedScopedTag[]>();
      for (const parsed of tags) {
        if (parsed.isShared && !allowSharedWrite) {
          this.safeReportError(
            "ingest",
            new InvalidRequestError(
              `Shared memory write denied for "${parsed.raw}" (allowSharedWrite is false)`
            ),
            parsed.raw,
            options?.hooks
          );
          continue;
        }
        const list = byScope.get(parsed.scope) ?? [];
        if (!list.some((x) => x.tag === parsed.tag)) list.push(parsed);
        byScope.set(parsed.scope, list);
      }

      const contentHash = computeMemoryContentHash(candidate.summary);
      const tokens = defaultTokenEstimator(candidate.summary);
      const normalizedKeywords = normalizeKeywords(
        candidate.keywords.length > 0 ? candidate.keywords : extractQueryKeywords(candidate.summary),
        {
          minLength: this.config.security?.minKeywordLength,
          maxLength: this.config.security?.maxKeywordLength,
          maxCount: this.config.security?.maxKeywordsPerMemory,
        }
      );

      const savedRecords: MemoryRecord[] = [];
      const now = Date.now();

      for (const [scope, scopedTags] of byScope.entries()) {
        const tagNames = scopedTags.map((t) => t.tag);
        try {
          // 1. Idempotency check on sourceMsgId + contentHash
          if (candidate.sourceMsgId) {
            const existingByMsg = await this.storage.findBySourceMessage(
              scope,
              candidate.sourceMsgId,
              contentHash
            );
            if (existingByMsg) {
              savedRecords.push(existingByMsg);
              continue;
            }
          }

          // 2. L1 exact contentHash dedup within the same scope.
          // Outside private user scopes, only merge when tag sets overlap to avoid crossing permission/topic boundaries.
          const existingHash = await this.storage.findByContentHash(scope, contentHash);
          const canMergeExact =
            existingHash !== null &&
            (scope.startsWith("user:") ||
              existingHash.tags.some((t) => tagNames.includes(t)));
          if (existingHash && canMergeExact) {
            const mergedTags = Array.from(new Set([...existingHash.tags, ...tagNames]));
            const mergedKeywords = normalizeKeywords([...existingHash.keywords, ...normalizedKeywords], {
              maxCount: 32,
            });
            const updated = await this.storage.update(existingHash.id, {
              tags: mergedTags,
              keywords: mergedKeywords,
              importance: Math.max(existingHash.importance, candidate.importance),
              pinned: existingHash.pinned || Boolean(candidate.pinned),
              updatedAt: now,
            });
            if (updated) {
              await this.storage.logEvent(
                updated.id,
                scope,
                "merge",
                `Exact contentHash dedup merge (tags: ${mergedTags.join(",")})`
              );
              savedRecords.push(updated);
              for (const t of mergedTags) this.scheduleMirror(scope, t);
              continue;
            }
          }

          // 3. L1 near-duplicate merge via Jaccard + character bigram overlap
          if (normalizedKeywords.length > 0) {
            const nearby = await this.storage.queryByKeywords({
              scope,
              tags: tagNames,
              keywords: normalizedKeywords,
              matchMode: "any",
              limit: 20,
              now,
            });
            let mergedNear: MemoryRecord | null = null;
            for (const hit of nearby) {
              const jaccard = computeKeywordJaccard(hit.memory.keywords, normalizedKeywords);
              const bigram = computeTextBigramOverlap(hit.memory.summary, candidate.summary);
              if (jaccard >= dedupThreshold && bigram >= 0.55) {
                const mergedTags = Array.from(new Set([...hit.memory.tags, ...tagNames]));
                const mergedKeywords = normalizeKeywords(
                  [...hit.memory.keywords, ...normalizedKeywords],
                  { maxCount: 32 }
                );
                const nextSummary =
                  candidate.summary.length > hit.memory.summary.length
                    ? candidate.summary
                    : hit.memory.summary;
                mergedNear = await this.storage.update(hit.memory.id, {
                  summary: nextSummary,
                  tokens: defaultTokenEstimator(nextSummary),
                  contentHash: computeMemoryContentHash(nextSummary),
                  tags: mergedTags,
                  keywords: mergedKeywords,
                  importance: Math.max(hit.memory.importance, candidate.importance),
                  pinned: hit.memory.pinned || Boolean(candidate.pinned),
                  updatedAt: now,
                });
                if (mergedNear) {
                  await this.storage.logEvent(
                    mergedNear.id,
                    scope,
                    "merge",
                    `L1 Jaccard merge (jaccard=${jaccard.toFixed(2)}, bigram=${bigram.toFixed(2)})`
                  );
                }
                break;
              }
            }
            if (mergedNear) {
              savedRecords.push(mergedNear);
              for (const t of mergedNear.tags) this.scheduleMirror(scope, t);
              continue;
            }
          }

          // 4. L2 optional conflict resolution / supersede chain
          let supersedesId: string | undefined;
          if (enableConflictResolution && candidate.supersedesHint) {
            const hintKeywords = extractQueryKeywords(candidate.supersedesHint, { maxCount: 10 });
            if (hintKeywords.length > 0) {
              const oldHits = await this.storage.queryByKeywords({
                scope,
                tags: tagNames,
                keywords: hintKeywords,
                matchMode: "any",
                limit: 10,
                now,
              });
              for (const oldHit of oldHits) {
                if (oldHit.memory.pinned) continue;
                const overlap = computeKeywordJaccard(oldHit.memory.keywords, hintKeywords);
                const textHit =
                  oldHit.memory.summary
                    .toLowerCase()
                    .includes(candidate.supersedesHint.toLowerCase()) ||
                  computeTextBigramOverlap(oldHit.memory.summary, candidate.supersedesHint) >= 0.4;
                if (overlap >= 0.4 || textHit) {
                  supersedesId = oldHit.memory.id;
                  await this.storage.update(oldHit.memory.id, {
                    status: "superseded",
                    updatedAt: now,
                  });
                  await this.storage.logEvent(
                    oldHit.memory.id,
                    scope,
                    "supersede",
                    `Superseded by new memory (hint: "${candidate.supersedesHint}")`
                  );
                  break;
                }
              }
            }
          }

          // 5. Save independent record for this scope
          const saved = await this.storage.save({
            scope,
            tags: tagNames,
            summary: candidate.summary,
            kind: candidate.kind,
            importance: candidate.importance,
            pinned: candidate.pinned,
            status: "active",
            supersedesId,
            contentHash,
            tokens,
            sourceUserId: candidate.sourceUserId,
            sourceSessionId: candidate.sourceSessionId,
            sourceMsgId: candidate.sourceMsgId,
            keywords: normalizedKeywords,
            metadata: candidate.metadata,
            expiresAt: candidate.expiresAt,
            createdAt: now,
            updatedAt: now,
          });

          await this.storage.logEvent(
            saved.id,
            scope,
            supersedesId ? "supersede" : "add",
            supersedesId ? `Supersedes ${supersedesId}` : `Added to tags: ${tagNames.join(",")}`
          );

          // 6. Auto-prune if tag exceeds capacity
          for (const tag of tagNames) {
            await this.storage.pruneTag(scope, tag, maxEntriesPerTag);
            this.scheduleMirror(scope, tag);
          }

          savedRecords.push(saved);
        } catch (err) {
          this.safeReportError("ingest", err, `Failed ingesting into scope=${scope}`, options?.hooks);
        }
      }

      return savedRecords;
    });
  }

  /**
   * Manually adds a memory record under explicit tag(s) (enforces `allowSharedWrite`).
   */
  async add(input: {
    userId: string;
    tags: string[];
    summary: string;
    keywords?: string[];
    kind?: MemoryKind;
    importance?: number;
    pinned?: boolean;
    supersedesHint?: string;
    metadata?: Record<string, unknown>;
    expiresAt?: number;
    allowSharedWrite?: boolean;
  }): Promise<MemoryRecord[]> {
    const allowSharedWrite =
      input.allowSharedWrite ??
      this.config.security?.allowSharedWrite ??
      DEFAULT_MEMORY_DEFAULTS.allowSharedWrite;

    const parsedTags = input.tags.map((t) => parseScopedTag(t, input.userId));
    if (!allowSharedWrite) {
      const forbidden = parsedTags.find((t) => t.isShared);
      if (forbidden) {
        throw new InvalidRequestError(
          `Writing to shared memory tag "${forbidden.raw}" is denied (allowSharedWrite is false)`
        );
      }
    }

    const summary = input.summary.trim().slice(
      0,
      this.config.security?.maxSummaryLength ?? DEFAULT_MEMORY_DEFAULTS.maxSummaryLength
    );
    if (!summary) {
      throw new InvalidRequestError("Memory summary must not be empty");
    }

    return this.ingest(
      {
        summary,
        keywords: input.keywords ?? extractQueryKeywords(summary),
        kind: input.kind ?? "fact",
        importance: input.importance ?? 0.6,
        pinned: input.pinned,
        supersedesHint: input.supersedesHint,
        tags: parsedTags,
        sourceUserId: input.userId,
        metadata: input.metadata,
        expiresAt: input.expiresAt,
      },
      { allowSharedWrite }
    );
  }

  /**
   * Retrieves relevant memories via `MemoryRetriever`.
   */
  async search(options: {
    query: string;
    userId?: string;
    sessionId?: string;
    tags: string[] | ParsedScopedTag[];
    previousUserText?: string;
    retrieval?: MemoryRetrievalOptions;
    hooks?: MemoryHooks;
    recordHits?: boolean;
    now?: number;
  }): Promise<{
    memories: ScoredMemory[];
    formattedContext: string;
    estimatedTokens: number;
    durationMs: number;
  }> {
    const parsedTags: ParsedScopedTag[] = options.tags.map((t) => {
      if (typeof t === "string") {
        if (!options.userId) {
          throw new InvalidRequestError("userId is required when passing raw string tags to search()");
        }
        return parseScopedTag(t, options.userId);
      }
      return t;
    });

    return this.retriever.retrieve({
      query: options.query,
      readTags: parsedTags,
      previousUserText: options.previousUserText,
      userId: options.userId,
      sessionId: options.sessionId,
      options: options.retrieval,
      hooks: options.hooks,
      recordHits: options.recordHits,
      now: options.now,
    });
  }

  async getById(id: string): Promise<MemoryRecord | null> {
    return this.storage.getById(id);
  }

  async update(id: string, patch: MemoryRecordPatch): Promise<MemoryRecord | null> {
    return this.enqueueWrite(async () => {
      const nextPatch: MemoryRecordPatch = { ...patch, updatedAt: patch.updatedAt ?? Date.now() };
      if (patch.summary !== undefined) {
        nextPatch.tokens = patch.tokens ?? defaultTokenEstimator(patch.summary);
        nextPatch.contentHash = patch.contentHash ?? computeMemoryContentHash(patch.summary);
      }
      const updated = await this.storage.update(id, nextPatch);
      if (updated) {
        for (const t of updated.tags) this.scheduleMirror(updated.scope, t);
      }
      return updated;
    });
  }

  async pin(id: string, pinned: boolean = true): Promise<MemoryRecord | null> {
    return this.update(id, { pinned });
  }

  async delete(id: string, hardDelete: boolean = false): Promise<boolean> {
    return this.enqueueWrite(async () => {
      const existing = await this.storage.getById(id);
      if (!existing) return false;
      const ok = await this.storage.delete(id, hardDelete);
      if (ok && !hardDelete) {
        await this.storage.logEvent(id, existing.scope, "delete", "Deleted via MemoryManager");
      }
      if (ok) {
        for (const t of existing.tags) this.scheduleMirror(existing.scope, t);
      }
      return ok;
    });
  }

  async list(filter?: MemoryListFilter): Promise<MemoryRecord[]> {
    return this.storage.list(filter);
  }

  async listTags(scope?: string): Promise<MemoryTagSummary[]> {
    return this.storage.listTags(scope);
  }

  async getStats(scope?: string, tag?: string): Promise<MemoryStats> {
    return this.storage.getStats(scope, tag);
  }

  async getEvents(memoryId: string): Promise<MemoryEvent[]> {
    return this.storage.getEvents(memoryId);
  }

  async renameTag(scope: string, oldTag: string, newTag: string): Promise<number> {
    return this.enqueueWrite(async () => {
      const count = await this.storage.renameTag(scope, oldTag, newTag);
      if (count > 0) this.scheduleMirror(scope, newTag);
      return count;
    });
  }

  async mergeTags(scope: string, sources: string[], target: string): Promise<number> {
    return this.enqueueWrite(async () => {
      const count = await this.storage.mergeTags(scope, sources, target);
      if (count > 0) this.scheduleMirror(scope, target);
      return count;
    });
  }

  async clearTag(scope: string, tag: string, hardDelete: boolean = false): Promise<number> {
    return this.enqueueWrite(async () => {
      const count = await this.storage.clearTag(scope, tag, hardDelete);
      if (count > 0) this.scheduleMirror(scope, tag);
      return count;
    });
  }

  async prune(scope?: string, tag?: string): Promise<{ archivedIds: string[] }> {
    return this.enqueueWrite(async () => {
      const maxEntries =
        this.config.retention?.maxEntriesPerTag ?? DEFAULT_MEMORY_DEFAULTS.maxEntriesPerTag;
      const archivedIds: string[] = [];

      if (scope && tag) {
        const res = await this.storage.pruneTag(scope, tag, maxEntries);
        archivedIds.push(...res.archivedIds);
      } else {
        const tags = await this.storage.listTags(scope);
        for (const t of tags) {
          if (tag && t.tag !== tag) continue;
          const res = await this.storage.pruneTag(t.scope, t.tag, maxEntries);
          archivedIds.push(...res.archivedIds);
        }
      }

      return { archivedIds };
    });
  }

  /**
   * Consolidates near-duplicate active memories strictly within a SINGLE `(scope, tag)` partition.
   * Never aggregates across different users, projects, or tags (OWASP ASI06).
   */
  async consolidate(options: MemoryConsolidateOptions): Promise<MemoryConsolidateResult> {
    if (!options.scope || !options.tag) {
      throw new InvalidRequestError("consolidate() requires explicit scope and tag");
    }

    const dryRun = options.dryRun ?? false;
    const threshold =
      this.config.retention?.dedupJaccardThreshold ??
      DEFAULT_MEMORY_DEFAULTS.dedupJaccardThreshold;
    const maxInspect = options.maxMemoriesToInspect ?? 200;

    return this.enqueueWrite(async () => {
      const records = await this.storage.list({
        scope: options.scope,
        tags: [options.tag],
        status: "active",
        limit: maxInspect,
      });

      const nonPinned = records.filter((r) => !r.pinned);
      const consumed = new Set<string>();
      const supersededIds: string[] = [];
      const createdIds: string[] = [];
      let mergedCount = 0;
      const now = Date.now();

      for (let i = 0; i < nonPinned.length; i++) {
        const a = nonPinned[i];
        if (consumed.has(a.id)) continue;

        const cluster: MemoryRecord[] = [a];
        for (let j = i + 1; j < nonPinned.length; j++) {
          const b = nonPinned[j];
          if (consumed.has(b.id)) continue;
          const jaccard = computeKeywordJaccard(a.keywords, b.keywords);
          const bigram = computeTextBigramOverlap(a.summary, b.summary);
          if (jaccard >= threshold * 0.85 || bigram >= 0.65) {
            cluster.push(b);
            consumed.add(b.id);
          }
        }

        if (cluster.length <= 1) continue;
        consumed.add(a.id);

        // Sort newest / longest first for deterministic heuristic consolidation
        cluster.sort((x, y) => {
          if (y.importance !== x.importance) return y.importance - x.importance;
          return y.createdAt - x.createdAt;
        });

        let consolidatedSummary = cluster.reduce(
          (best, cur) => (cur.summary.length > best.length ? cur.summary : best),
          cluster[0].summary
        );

        if (options.provider && !dryRun) {
          try {
            const resp = await options.provider.chat({
              system: "Merge these related memory facts into one concise, factual statement without losing key details.",
              messages: [
                {
                  role: "user",
                  content: cluster.map((c, idx) => `${idx + 1}. ${c.summary}`).join("\n"),
                },
              ],
              temperature: 0,
              customOptions: { noCache: true },
            });
            if (resp.content.trim().length > 0) {
              consolidatedSummary = resp.content.trim().slice(
                0,
                this.config.security?.maxSummaryLength ?? DEFAULT_MEMORY_DEFAULTS.maxSummaryLength
              );
            }
          } catch (err) {
            this.safeReportError("storage", err, "consolidate provider fallback to heuristic merge");
          }
        }

        const mergedKeywords = normalizeKeywords(
          cluster.flatMap((c) => c.keywords),
          { maxCount: 24 }
        );
        const mergedTags = Array.from(new Set(cluster.flatMap((c) => c.tags)));
        const maxImportance = Math.max(...cluster.map((c) => c.importance));

        mergedCount += cluster.length - 1;

        if (dryRun) {
          for (const c of cluster) supersededIds.push(c.id);
          continue;
        }

        const created = await this.storage.save({
          scope: options.scope,
          tags: mergedTags,
          summary: consolidatedSummary,
          kind: cluster[0].kind,
          importance: maxImportance,
          pinned: false,
          status: "active",
          supersedesId: cluster[0].id,
          contentHash: computeMemoryContentHash(consolidatedSummary),
          tokens: defaultTokenEstimator(consolidatedSummary),
          sourceUserId: cluster[0].sourceUserId,
          keywords: mergedKeywords,
          createdAt: now,
          updatedAt: now,
        });
        createdIds.push(created.id);
        await this.storage.logEvent(
          created.id,
          options.scope,
          "consolidate",
          `Consolidated ${cluster.length} memories in ${options.scope}:${options.tag}`
        );

        for (const c of cluster) {
          await this.storage.update(c.id, { status: "superseded", updatedAt: now });
          await this.storage.logEvent(
            c.id,
            options.scope,
            "consolidate",
            `Superseded by consolidated memory ${created.id}`
          );
          supersededIds.push(c.id);
        }
      }

      if (!dryRun && createdIds.length > 0) {
        this.scheduleMirror(options.scope, options.tag);
      }

      return {
        scope: options.scope,
        tag: options.tag,
        dryRun,
        inspectedCount: records.length,
        mergedCount,
        supersededIds,
        createdIds,
      };
    });
  }

  async rebuildIndex(): Promise<void> {
    await this.storage.rebuildFTS();
  }

  /**
   * Cancels any pending mirror export timers synchronously and marks the manager closed
   * so synchronous client shutdown never leaks timers or writes to a closed DB.
   */
  cancelPendingTimers(): void {
    this.closed = true;
    for (const timer of this.mirrorTimers.values()) {
      clearTimeout(timer);
    }
    this.mirrorTimers.clear();
  }

  /**
   * Exports memories as Markdown (human-readable mirror) or JSON.
   */
  async export(options: MemoryExportOptions = {}): Promise<string> {
    const records = await this.storage.list({
      scope: options.scope,
      tags: options.tags,
      status: options.includeInactive ? undefined : "active",
    });

    if (options.format === "json") {
      return JSON.stringify(records, null, 2);
    }

    const lines: string[] = [
      `# Persistent Memories`,
      options.scope ? `*Scope: ${options.scope}*` : "*All Scopes*",
      "",
    ];

    for (const r of records) {
      const date = new Date(r.updatedAt || r.createdAt).toISOString().slice(0, 10);
      const pin = r.pinned ? " [PINNED]" : "";
      lines.push(`## [${r.kind}]${pin} (${date}) — ${r.scope}:${r.tags.join(",")}`);
      lines.push(r.summary);
      if (r.keywords.length > 0) {
        lines.push(`- Keywords: ${r.keywords.join(", ")}`);
      }
      lines.push(`- Importance: ${r.importance.toFixed(2)} | Hits: ${r.hitCount} | Status: ${r.status}`);
      lines.push("");
    }

    return lines.join("\n").trim();
  }

  /**
   * Imports previously exported JSON memory records.
   * By default enforces write-path security validation (`allowSharedWrite`, prompt-injection check,
   * length limits, marker stripping, and tag normalization). Pass `{ skipValidation: true }` to bypass.
   */
  async import(
    data: string | MemoryRecord[],
    options?: { skipValidation?: boolean; allowSharedWrite?: boolean }
  ): Promise<number> {
    const items: MemoryRecord[] = typeof data === "string" ? JSON.parse(data) : data;
    if (!Array.isArray(items)) {
      throw new InvalidRequestError("import() expects an array of MemoryRecord or JSON string");
    }

    const skipValidation = options?.skipValidation === true;
    const allowSharedWrite =
      options?.allowSharedWrite ??
      this.config.security?.allowSharedWrite ??
      DEFAULT_MEMORY_DEFAULTS.allowSharedWrite;
    const maxSummaryLength =
      this.config.security?.maxSummaryLength ?? DEFAULT_MEMORY_DEFAULTS.maxSummaryLength;
    const injectionPolicy =
      this.config.security?.injectionPolicy ?? DEFAULT_MEMORY_DEFAULTS.injectionPolicy;

    return this.enqueueWrite(async () => {
      let imported = 0;
      for (const item of items) {
        if (!item?.scope || !item?.summary || !Array.isArray(item.tags)) continue;

        let summary = item.summary;
        let tags = item.tags;
        let keywords = item.keywords ?? extractQueryKeywords(summary);

        if (!skipValidation) {
          const isShared =
            item.scope.startsWith("shared:") ||
            item.scope.startsWith("org:") ||
            item.scope.startsWith("project:") ||
            item.scope.startsWith("team:") ||
            item.scope === "shared";
          if (isShared && !allowSharedWrite) {
            this.safeReportError(
              "ingest",
              new InvalidRequestError(
                `Shared memory import denied for scope "${item.scope}" (allowSharedWrite is false)`
              ),
              item.scope
            );
            continue;
          }

          summary = stripNestedMarkers(summary, this.config.boundaryTags).slice(0, maxSummaryLength);
          if (!summary) continue;

          if (detectPromptInjection(summary)) {
            this.safeReportError(
              "validate",
              new Error("Potential prompt injection detected in imported memory summary"),
              summary.slice(0, 120)
            );
            if (injectionPolicy === "reject") {
              continue;
            }
          }

          const normalizedTags: string[] = [];
          for (const t of tags) {
            if (typeof t !== "string") continue;
            try {
              const nt = normalizeTagName(t);
              if (nt && !normalizedTags.includes(nt)) normalizedTags.push(nt);
            } catch {
              // skip invalid tag names
            }
          }
          if (normalizedTags.length === 0) continue;
          tags = normalizedTags;

          keywords = normalizeKeywords(keywords, {
            minLength: this.config.security?.minKeywordLength,
            maxLength: this.config.security?.maxKeywordLength,
            maxCount: this.config.security?.maxKeywordsPerMemory,
          });
        }

        const hash = skipValidation
          ? item.contentHash || computeMemoryContentHash(summary)
          : computeMemoryContentHash(summary);
        const dup = await this.storage.findByContentHash(item.scope, hash);
        if (dup) continue;
        await this.storage.save({
          scope: item.scope,
          tags,
          summary,
          kind: item.kind ?? "fact",
          importance: Math.max(0, Math.min(1, item.importance ?? 0.5)),
          pinned: Boolean(item.pinned),
          status: item.status ?? "active",
          supersedesId: item.supersedesId,
          contentHash: hash,
          tokens: skipValidation ? item.tokens || defaultTokenEstimator(summary) : defaultTokenEstimator(summary),
          sourceUserId: item.sourceUserId,
          sourceSessionId: item.sourceSessionId,
          sourceMsgId: item.sourceMsgId,
          keywords,
          metadata: item.metadata,
          expiresAt: item.expiresAt,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        });
        imported++;
      }
      return imported;
    });
  }

  /**
   * Formats scored memories into the OWASP ASI06 safe container block.
   */
  formatRetrievedMemories(memories: ScoredMemory[]): string {
    return formatRetrievedMemories(memories);
  }

  /**
   * Flushes pending timers/writes and closes the underlying storage.
   */
  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
    await this.storage.close();
  }
}
