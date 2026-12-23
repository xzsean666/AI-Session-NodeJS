import { defaultTokenEstimator, type TokenEstimatorFn } from "../context/token-estimator.js";
import { parseScopedTag } from "../memory/tag-utils.js";
import type { IKnowledgeStore } from "../storage/knowledge-store-interface.js";
import { InvalidRequestError } from "../types/errors.js";
import {
  DEFAULT_KNOWLEDGE_DEFAULTS,
  type KbRegisterInput,
  type KbSearchOptions,
  type KbSourceInfo,
  type KbUpsertDocumentInput,
  type KnowledgeBuildContextOptions,
  type KnowledgeChunkInput,
  type KnowledgeConfig,
  type KnowledgeContextResult,
  type KnowledgeDocumentRecord,
  type KnowledgeMode,
  type KnowledgeSearchOptions,
  type KnowledgeStats,
  type KnowledgeSyncResult,
  type KnowledgeToolOptions,
  type KnowledgeVectorSearchFn,
  type ScopedTagRef,
  type ScoredKnowledgeChunk,
  type TagSearchOptions,
  type TagSourceInfo,
  type TagSyncDirectoryInput,
  type TagUpsertDocumentInput,
} from "../types/knowledge.js";
import type { ParsedScopedTag } from "../types/memory.js";
import type { ToolSpec } from "../types/session.js";
import { safeInvokeHook, type KnowledgeSearchEvent } from "../types/telemetry.js";
import { extractCodeSkeleton } from "./code-skeleton.js";
import type { KnowledgeFsAdapter, KnowledgeFsWatcherHandle } from "./fs-sync.js";
import { chunkMarkdown } from "./markdown-chunker.js";
import {
  expandKnowledgeQuery,
  formatKnowledgeTOC,
  fuseChunksRRF,
  hashKnowledgeContent,
} from "./query-utils.js";

function getExtension(filePath: string): string {
  const clean = filePath.split(/[?#]/)[0];
  const lastSlash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function buildChunksForContent(
  docId: string,
  content: string,
  options: {
    mode: KnowledgeMode;
    tokenEstimator: TokenEstimatorFn;
    maxSectionTokens: number;
    overlapTokens: number;
  }
): { chunks: KnowledgeChunkInput[]; totalTokens: number } {
  const ext = getExtension(docId);
  const { mode, tokenEstimator, maxSectionTokens, overlapTokens } = options;

  let chunks: KnowledgeChunkInput[];
  if (mode === "skeleton" || ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".jsx") {
    const skeleton = mode === "full" ? content : extractCodeSkeleton(docId, content);
    chunks = [
      {
        heading: docId,
        content: skeleton,
        tokens: tokenEstimator(`${docId}\n${skeleton}`),
      },
    ];
  } else if (ext === ".md" || ext === ".markdown" || ext === ".txt" || !ext) {
    if (mode === "full") {
      chunks = [
        {
          heading: docId,
          content,
          tokens: tokenEstimator(`${docId}\n${content}`),
        },
      ];
    } else {
      const sections = chunkMarkdown(docId, content, {
        tokenEstimator,
        maxSectionTokens,
        overlapTokens,
      });
      chunks = sections.map((s) => ({
        heading: s.heading,
        content: s.content,
        tokens: s.tokens,
      }));
    }
  } else {
    chunks = [
      {
        heading: docId,
        content,
        tokens: tokenEstimator(`${docId}\n${content}`),
      },
    ];
  }

  const totalTokens = chunks.reduce((sum, c) => sum + c.tokens, 0);
  return { chunks, totalTokens };
}

function normalizeKbId(raw: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new InvalidRequestError("Knowledge base id must be a non-empty string");
  }
  const normalized = raw.trim();
  if (normalized.length > 128) {
    throw new InvalidRequestError(`Knowledge base id "${normalized}" exceeds 128 characters`);
  }
  if (normalized.includes(":")) {
    throw new InvalidRequestError(
      `Knowledge base id "${normalized}" must not contain ":" (reserved for scoped tag namespaces)`
    );
  }
  return normalized;
}

function validateAndDeduplicateKbIds(kbs?: string[]): string[] {
  if (!kbs || kbs.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of kbs) {
    const id = normalizeKbId(raw);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function resolveAuthorizedTags(
  userId: string,
  rawTags: string[],
  options: { allowSharedWrite?: boolean; maxTags: number; isWrite: boolean }
): ParsedScopedTag[] {
  if (!Array.isArray(rawTags)) {
    throw new InvalidRequestError("Knowledge tags must be an array of strings");
  }
  const seen = new Set<string>();
  const out: ParsedScopedTag[] = [];
  for (const raw of rawTags) {
    const parsed = parseScopedTag(raw, userId);
    const key = `${parsed.scope}\0${parsed.tag}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(parsed);
    }
  }
  if (out.length > options.maxTags) {
    throw new InvalidRequestError(
      `Too many knowledge tags (${out.length}); maximum allowed is ${options.maxTags}`
    );
  }
  if (options.isWrite && !options.allowSharedWrite) {
    const forbidden = out.find((t) => t.isShared);
    if (forbidden) {
      throw new InvalidRequestError(
        `Writing to shared knowledge tag "${forbidden.raw}" is denied (allowSharedWrite is false)`
      );
    }
  }
  return out;
}

function toCanonicalTag(ref: ScopedTagRef): string {
  return `${ref.scope}:${ref.tag}`;
}

function groupParsedTagsByScope(tags: ParsedScopedTag[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const t of tags) {
    const list = map.get(t.scope) ?? [];
    if (!list.includes(t.tag)) {
      list.push(t.tag);
    }
    map.set(t.scope, list);
  }
  return map;
}

export interface KnowledgeServiceOptions extends KnowledgeConfig {
  /** Optional Node.js filesystem adapter (automatically injected by `ai-session`). */
  fsAdapter?: KnowledgeFsAdapter;
  /** Optional telemetry hook invoked after every search/buildContext call. */
  onSearch?: (event: KnowledgeSearchEvent) => void;
}

/**
 * Unified, runtime-agnostic dual-pool Knowledge Base service.
 *
 * Manages two strictly isolated pools under one cohesive API:
 * - `knowledge.kb`: Application-level named knowledge bases (`ai_kb_*`)
 * - `knowledge.tag`: Multi-tenant scoped-tag knowledge bases (`ai_tag_kb_*`)
 *
 * Also exposes unified `search()`, `buildContext()`, and a generic model-agnostic
 * `createTool()` helper with strict server-side authorization whitelists.
 */
export class KnowledgeService {
  private static defaultFsAdapter?: KnowledgeFsAdapter;

  /**
   * Registers the default filesystem adapter (automatically called by the `ai-session` Node entrypoint).
   */
  static registerFsAdapter(adapter: KnowledgeFsAdapter): void {
    KnowledgeService.defaultFsAdapter = adapter;
  }

  public readonly store: IKnowledgeStore;
  public readonly config: KnowledgeConfig;
  private readonly fsAdapter?: KnowledgeFsAdapter;
  private readonly tokenEstimator: TokenEstimatorFn;
  private readonly defaultLimit: number;
  private readonly defaultMaxTokens?: number;
  private readonly defaultAllowSharedWrite: boolean;
  private readonly maxTagsPerSession: number;
  private readonly defaultVectorSearch?: KnowledgeVectorSearchFn;
  private readonly onSearch?: (event: KnowledgeSearchEvent) => void;

  private readonly watchers = new Map<string, KnowledgeFsWatcherHandle>();
  private readonly kbRegistrations = new Map<string, KbRegisterInput>();
  private readonly tagSyncRegistrations = new Map<string, TagSyncDirectoryInput>();

  /** Application-level named KB pool (`kb`), isolated from the `tag` pool. */
  public readonly kb: {
    register: (input: KbRegisterInput) => Promise<KnowledgeSyncResult>;
    upsert: (input: KbUpsertDocumentInput) => KnowledgeDocumentRecord;
    sync: (kbId: string) => Promise<KnowledgeSyncResult>;
    deleteDoc: (kbId: string, docId: string) => boolean;
    delete: (kbId: string) => boolean;
    getSource: (kbId: string) => KbSourceInfo | null;
    listSources: (kbIds?: string[]) => KbSourceInfo[];
    listDocs: (kbId: string) => KnowledgeDocumentRecord[];
    search: (options: KbSearchOptions) => Promise<ScoredKnowledgeChunk[]>;
    buildContext: (
      options: KbSearchOptions & { prompt?: string; maxTokens?: number; includeTOC?: boolean }
    ) => Promise<KnowledgeContextResult>;
  };

  /** Multi-tenant scoped-tag KB pool (`tag`), physically isolated from the `kb` pool. */
  public readonly tag: {
    upsert: (input: TagUpsertDocumentInput) => KnowledgeDocumentRecord[];
    syncDirectory: (input: TagSyncDirectoryInput) => Promise<KnowledgeSyncResult>;
    deleteDoc: (input: {
      userId: string;
      docId: string;
      tags?: string[];
      allowSharedWrite?: boolean;
    }) => boolean;
    deleteTag: (input: {
      userId: string;
      tag: string;
      allowSharedWrite?: boolean;
    }) => boolean;
    listSources: (input: { userId: string; readTags: string[] }) => TagSourceInfo[];
    listDocs: (input: { userId: string; readTags: string[] }) => KnowledgeDocumentRecord[];
    search: (options: TagSearchOptions) => Promise<ScoredKnowledgeChunk[]>;
    buildContext: (
      options: TagSearchOptions & { prompt?: string; maxTokens?: number; includeTOC?: boolean }
    ) => Promise<KnowledgeContextResult>;
  };

  constructor(store: IKnowledgeStore, options: KnowledgeServiceOptions = {}) {
    this.store = store;
    this.config = options;
    this.fsAdapter = options.fsAdapter ?? KnowledgeService.defaultFsAdapter;
    this.tokenEstimator = options.tokenEstimator ?? defaultTokenEstimator;
    this.defaultLimit = options.defaultLimit ?? DEFAULT_KNOWLEDGE_DEFAULTS.limit;
    this.defaultMaxTokens = options.defaultMaxTokens;
    this.defaultAllowSharedWrite =
      options.allowSharedWrite ?? DEFAULT_KNOWLEDGE_DEFAULTS.allowSharedWrite;
    this.maxTagsPerSession =
      options.maxTagsPerSession ?? DEFAULT_KNOWLEDGE_DEFAULTS.maxTagsPerSession;
    this.defaultVectorSearch = options.vectorSearch;
    this.onSearch = options.onSearch;

    this.kb = {
      register: (input) => this.registerKb(input),
      upsert: (input) => this.upsertKbDoc(input),
      sync: (kbId) => this.syncKb(kbId),
      deleteDoc: (kbId, docId) => this.store.deleteKbDocument(normalizeKbId(kbId), docId),
      delete: (kbId) => this.deleteKb(kbId),
      getSource: (kbId) => this.store.getKbSource(normalizeKbId(kbId)),
      listSources: (kbIds) =>
        this.store.listKbSources(kbIds ? validateAndDeduplicateKbIds(kbIds) : undefined),
      listDocs: (kbId) => this.store.listKbDocuments(normalizeKbId(kbId)),
      search: (opts) => this.search({ kbs: opts.kbs, query: opts.query, history: opts.history, limit: opts.limit, fallbackOnNoMatch: opts.fallbackOnNoMatch, vectorSearch: opts.vectorSearch }),
      buildContext: (opts) => this.buildContext({ kbs: opts.kbs, query: opts.query, history: opts.history, limit: opts.limit, fallbackOnNoMatch: opts.fallbackOnNoMatch, vectorSearch: opts.vectorSearch, prompt: opts.prompt, maxTokens: opts.maxTokens, includeTOC: opts.includeTOC }),
    };

    this.tag = {
      upsert: (input) => this.upsertTagDoc(input),
      syncDirectory: (input) => this.syncTagDirectory(input),
      deleteDoc: (input) => this.deleteTagDoc(input),
      deleteTag: (input) => this.deleteTag(input),
      listSources: (input) => this.listTagSources(input),
      listDocs: (input) => this.listTagDocs(input),
      search: (opts) => this.search({ userId: opts.userId, readTags: opts.readTags, query: opts.query, history: opts.history, limit: opts.limit, fallbackOnNoMatch: opts.fallbackOnNoMatch, vectorSearch: opts.vectorSearch }),
      buildContext: (opts) => this.buildContext({ userId: opts.userId, readTags: opts.readTags, query: opts.query, history: opts.history, limit: opts.limit, fallbackOnNoMatch: opts.fallbackOnNoMatch, vectorSearch: opts.vectorSearch, prompt: opts.prompt, maxTokens: opts.maxTokens, includeTOC: opts.includeTOC }),
    };
  }

  private requireFsAdapter(): KnowledgeFsAdapter {
    if (!this.fsAdapter) {
      throw new InvalidRequestError(
        "Filesystem knowledge sync requires a Node.js fs adapter; import from 'ai-session' or pass options.fsAdapter"
      );
    }
    return this.fsAdapter;
  }

  private attachWatcher(key: string, targetPath: string, debounceMs: number, onChange: () => void): void {
    this.detachWatcher(key);
    const fsAdapter = this.fsAdapter;
    if (!fsAdapter) return;
    const handle = fsAdapter.watch(targetPath, debounceMs, onChange);
    if (handle) {
      this.watchers.set(key, handle);
    }
  }

  private detachWatcher(key: string): void {
    const existing = this.watchers.get(key);
    if (existing) {
      existing.close();
      this.watchers.delete(key);
    }
  }

  // =========================================================================
  // Application KB Pool (`kb`) implementation
  // =========================================================================

  private async registerKb(input: KbRegisterInput): Promise<KnowledgeSyncResult> {
    const kbId = normalizeKbId(input.id);
    if (!input.path && input.content === undefined && !input.files) {
      throw new InvalidRequestError(
        `Knowledge source "${kbId}" requires at least one of path, content, or files`
      );
    }

    const mode = input.mode ?? DEFAULT_KNOWLEDGE_DEFAULTS.mode;
    const tokenEstimator = input.tokenEstimator ?? this.tokenEstimator;
    const maxSectionTokens = input.maxSectionTokens ?? DEFAULT_KNOWLEDGE_DEFAULTS.maxSectionTokens;
    const overlapTokens = input.overlapTokens ?? DEFAULT_KNOWLEDGE_DEFAULTS.overlapTokens;

    this.kbRegistrations.set(kbId, { ...input, id: kbId, mode });

    this.store.upsertKbSource({
      id: kbId,
      title: input.title,
      description: input.description,
      mode,
      sourcePath: input.path ? this.requireFsAdapter().resolvePath(input.path) : undefined,
    });

    if (input.path) {
      const result = await this.syncKbFromPath(kbId, input, mode, tokenEstimator, maxSectionTokens, overlapTokens);
      if (input.watch) {
        this.attachWatcher(
          `kb:${kbId}`,
          input.path,
          input.watchDebounceMs ?? DEFAULT_KNOWLEDGE_DEFAULTS.watchDebounceMs,
          () => {
            this.syncKb(kbId).catch(() => {});
          }
        );
      }
      return result;
    }

    // Virtual files / direct content branch
    const virtualFiles: Array<{ docId: string; content: string }> = [];
    if (typeof input.content === "string") {
      virtualFiles.push({ docId: `${kbId}.md`, content: input.content });
    }
    if (input.files) {
      if (Array.isArray(input.files)) {
        for (const item of input.files) {
          if (item && typeof item.content === "string") {
            virtualFiles.push({ docId: item.path || "doc.md", content: item.content });
          }
        }
      } else {
        for (const [docId, fileContent] of Object.entries(input.files)) {
          if (typeof fileContent === "string") {
            virtualFiles.push({ docId, content: fileContent });
          }
        }
      }
    }

    const existingDocs = this.store.listKbDocuments(kbId);
    const nextDocIds = new Set<string>();
    let updatedFiles = 0;

    for (const vf of virtualFiles) {
      nextDocIds.add(vf.docId);
      const hash = hashKnowledgeContent(vf.content);
      const prev = this.store.getKbDocument(kbId, vf.docId);
      if (!input.forceReindex && prev && prev.contentHash === hash) {
        continue;
      }
      const { chunks, totalTokens } = buildChunksForContent(vf.docId, vf.content, {
        mode,
        tokenEstimator,
        maxSectionTokens,
        overlapTokens,
      });
      this.store.upsertKbDocument({
        kbId,
        docId: vf.docId,
        contentHash: hash,
        tokens: totalTokens,
        chunks,
      });
      updatedFiles++;
    }

    let deletedFiles = 0;
    for (const existing of existingDocs) {
      if (!nextDocIds.has(existing.docId)) {
        this.store.deleteKbDocument(kbId, existing.docId);
        deletedFiles++;
      }
    }

    const source = this.store.getKbSource(kbId);
    return {
      pool: "kb",
      sourceId: kbId,
      totalFiles: virtualFiles.length,
      updatedFiles,
      deletedFiles,
      isIncremental: updatedFiles < virtualFiles.length,
      totalChunks: source?.chunkCount ?? 0,
    };
  }

  private async syncKbFromPath(
    kbId: string,
    input: KbRegisterInput,
    mode: KnowledgeMode,
    tokenEstimator: TokenEstimatorFn,
    maxSectionTokens: number,
    overlapTokens: number
  ): Promise<KnowledgeSyncResult> {
    const fsAdapter = this.requireFsAdapter();
    const files = fsAdapter.scanPath(input.path!, {
      extensions: input.extensions,
      ignore: input.ignore,
    });
    const existingDocs = new Map(this.store.listKbDocuments(kbId).map((d) => [d.docId, d]));
    const currentSet = new Set<string>();
    let updatedFiles = 0;

    for (const file of files) {
      currentSet.add(file.relPath);
      const prev = existingDocs.get(file.relPath);
      const unchanged =
        !input.forceReindex && prev && prev.mtime === file.mtime && prev.size === file.size;
      if (unchanged) continue;

      const { content, hash } = fsAdapter.readFile(file.absPath);
      const { chunks, totalTokens } = buildChunksForContent(file.relPath, content, {
        mode,
        tokenEstimator,
        maxSectionTokens,
        overlapTokens,
      });
      this.store.upsertKbDocument({
        kbId,
        docId: file.relPath,
        contentHash: hash,
        mtime: file.mtime,
        size: file.size,
        tokens: totalTokens,
        chunks,
      });
      updatedFiles++;
    }

    let deletedFiles = 0;
    for (const docId of existingDocs.keys()) {
      if (!currentSet.has(docId)) {
        this.store.deleteKbDocument(kbId, docId);
        deletedFiles++;
      }
    }

    const source = this.store.getKbSource(kbId);
    return {
      pool: "kb",
      sourceId: kbId,
      totalFiles: files.length,
      updatedFiles,
      deletedFiles,
      isIncremental: updatedFiles < files.length,
      totalChunks: source?.chunkCount ?? 0,
    };
  }

  private async syncKb(kbId: string): Promise<KnowledgeSyncResult> {
    const normalized = normalizeKbId(kbId);
    const reg = this.kbRegistrations.get(normalized);
    if (!reg) {
      throw new InvalidRequestError(`Knowledge base "${normalized}" is not registered`);
    }
    return this.registerKb(reg);
  }

  private upsertKbDoc(input: KbUpsertDocumentInput): KnowledgeDocumentRecord {
    const kbId = normalizeKbId(input.kbId);
    const mode = input.mode ?? this.store.getKbSource(kbId)?.mode ?? DEFAULT_KNOWLEDGE_DEFAULTS.mode;
    const tokenEstimator = input.tokenEstimator ?? this.tokenEstimator;
    const maxSectionTokens = input.maxSectionTokens ?? DEFAULT_KNOWLEDGE_DEFAULTS.maxSectionTokens;
    const overlapTokens = input.overlapTokens ?? DEFAULT_KNOWLEDGE_DEFAULTS.overlapTokens;

    if (!this.store.getKbSource(kbId)) {
      this.store.upsertKbSource({ id: kbId, mode });
    }
    const { chunks, totalTokens } = buildChunksForContent(input.docId, input.content, {
      mode,
      tokenEstimator,
      maxSectionTokens,
      overlapTokens,
    });
    this.store.upsertKbDocument({
      kbId,
      docId: input.docId,
      title: input.title,
      contentHash: hashKnowledgeContent(input.content),
      tokens: totalTokens,
      metadata: input.metadata,
      chunks,
    });
    return this.store.getKbDocument(kbId, input.docId)!;
  }

  private deleteKb(kbId: string): boolean {
    const normalized = normalizeKbId(kbId);
    this.detachWatcher(`kb:${normalized}`);
    this.kbRegistrations.delete(normalized);
    return this.store.deleteKb(normalized);
  }

  // =========================================================================
  // Multi-Tenant Scoped Tag Pool (`tag`) implementation
  // =========================================================================

  private upsertTagDoc(input: TagUpsertDocumentInput): KnowledgeDocumentRecord[] {
    if (!input.docId || input.docId.trim().length === 0) {
      throw new InvalidRequestError("Document docId must be a non-empty string");
    }
    const parsedTags = resolveAuthorizedTags(input.userId, input.tags, {
      allowSharedWrite: input.allowSharedWrite ?? this.defaultAllowSharedWrite,
      maxTags: this.maxTagsPerSession,
      isWrite: true,
    });
    if (parsedTags.length === 0) {
      throw new InvalidRequestError("At least one tag is required when upserting a tagged document");
    }

    const mode = input.mode ?? DEFAULT_KNOWLEDGE_DEFAULTS.mode;
    const tokenEstimator = input.tokenEstimator ?? this.tokenEstimator;
    const maxSectionTokens = input.maxSectionTokens ?? DEFAULT_KNOWLEDGE_DEFAULTS.maxSectionTokens;
    const overlapTokens = input.overlapTokens ?? DEFAULT_KNOWLEDGE_DEFAULTS.overlapTokens;

    const { chunks, totalTokens } = buildChunksForContent(input.docId, input.content, {
      mode,
      tokenEstimator,
      maxSectionTokens,
      overlapTokens,
    });
    const contentHash = hashKnowledgeContent(input.content);

    const byScope = groupParsedTagsByScope(parsedTags);
    const docs: KnowledgeDocumentRecord[] = [];
    for (const [scope, tags] of byScope.entries()) {
      for (const tag of tags) {
        this.store.upsertTagSource({
          scope,
          tag,
          title: input.title,
          description: input.description,
          mode,
        });
      }
      this.store.upsertTagDocument({
        scope,
        tags,
        docId: input.docId,
        title: input.title,
        contentHash,
        tokens: totalTokens,
        metadata: input.metadata,
        chunks,
      });
      const saved = this.store.getTagDocument(scope, input.docId);
      if (saved) docs.push(saved);
    }
    return docs;
  }

  private async syncTagDirectory(input: TagSyncDirectoryInput): Promise<KnowledgeSyncResult> {
    const fsAdapter = this.requireFsAdapter();
    const parsedTags = resolveAuthorizedTags(input.userId, input.tags, {
      allowSharedWrite: input.allowSharedWrite ?? this.defaultAllowSharedWrite,
      maxTags: this.maxTagsPerSession,
      isWrite: true,
    });
    if (parsedTags.length === 0) {
      throw new InvalidRequestError("At least one tag is required when syncing a directory");
    }

    const mode = input.mode ?? DEFAULT_KNOWLEDGE_DEFAULTS.mode;
    const tokenEstimator = input.tokenEstimator ?? this.tokenEstimator;
    const maxSectionTokens = input.maxSectionTokens ?? DEFAULT_KNOWLEDGE_DEFAULTS.maxSectionTokens;
    const overlapTokens = input.overlapTokens ?? DEFAULT_KNOWLEDGE_DEFAULTS.overlapTokens;
    const resolvedPath = fsAdapter.resolvePath(input.path);

    const files = fsAdapter.scanPath(input.path, {
      extensions: input.extensions,
      ignore: input.ignore,
    });

    const byScope = groupParsedTagsByScope(parsedTags);
    let updatedFiles = 0;
    let deletedFiles = 0;
    let totalChunks = 0;

    for (const [scope, tags] of byScope.entries()) {
      for (const tag of tags) {
        this.store.upsertTagSource({
          scope,
          tag,
          title: input.title,
          description: input.description,
          mode,
          sourcePath: resolvedPath,
        });
      }

      const refs: ScopedTagRef[] = tags.map((tag) => ({ scope, tag }));
      const existingDocs = new Map(this.store.listTagDocuments(refs).map((d) => [d.docId, d]));
      const currentSet = new Set<string>();

      for (const file of files) {
        currentSet.add(file.relPath);
        const prev = existingDocs.get(file.relPath);
        const unchanged =
          !input.forceReindex && prev && prev.mtime === file.mtime && prev.size === file.size;
        if (unchanged) continue;

        const { content, hash } = fsAdapter.readFile(file.absPath);
        const { chunks, totalTokens } = buildChunksForContent(file.relPath, content, {
          mode,
          tokenEstimator,
          maxSectionTokens,
          overlapTokens,
        });
        this.store.upsertTagDocument({
          scope,
          tags,
          docId: file.relPath,
          contentHash: hash,
          mtime: file.mtime,
          size: file.size,
          tokens: totalTokens,
          chunks,
        });
        updatedFiles++;
      }

      for (const docId of existingDocs.keys()) {
        if (!currentSet.has(docId)) {
          this.store.deleteTagDocument(scope, docId, tags);
          deletedFiles++;
        }
      }

      const sources = this.store.listTagSources(refs);
      totalChunks += sources.reduce((sum, s) => sum + s.chunkCount, 0);
    }

    const watcherKey = `tag:${parsedTags.map((t) => toCanonicalTag(t)).sort().join(",")}`;
    this.tagSyncRegistrations.set(watcherKey, input);
    if (input.watch) {
      this.attachWatcher(
        watcherKey,
        input.path,
        input.watchDebounceMs ?? DEFAULT_KNOWLEDGE_DEFAULTS.watchDebounceMs,
        () => {
          this.syncTagDirectory({ ...input, watch: false }).catch(() => {});
        }
      );
    }

    return {
      pool: "tag",
      sourceId: parsedTags.map((t) => toCanonicalTag(t)).join(","),
      totalFiles: files.length,
      updatedFiles,
      deletedFiles,
      isIncremental: updatedFiles < files.length * byScope.size,
      totalChunks,
    };
  }

  private deleteTagDoc(input: {
    userId: string;
    docId: string;
    tags?: string[];
    allowSharedWrite?: boolean;
  }): boolean {
    if (!input.tags || input.tags.length === 0) {
      const userScope = parseScopedTag("default", input.userId).scope;
      return this.store.deleteTagDocument(userScope, input.docId);
    }
    const parsed = resolveAuthorizedTags(input.userId, input.tags, {
      allowSharedWrite: input.allowSharedWrite ?? this.defaultAllowSharedWrite,
      maxTags: this.maxTagsPerSession,
      isWrite: true,
    });
    const byScope = groupParsedTagsByScope(parsed);
    let deleted = false;
    for (const [scope, tags] of byScope.entries()) {
      if (this.store.deleteTagDocument(scope, input.docId, tags)) {
        deleted = true;
      }
    }
    return deleted;
  }

  private deleteTag(input: {
    userId: string;
    tag: string;
    allowSharedWrite?: boolean;
  }): boolean {
    const [parsed] = resolveAuthorizedTags(input.userId, [input.tag], {
      allowSharedWrite: input.allowSharedWrite ?? this.defaultAllowSharedWrite,
      maxTags: this.maxTagsPerSession,
      isWrite: true,
    });
    const canonical = toCanonicalTag(parsed);
    for (const key of Array.from(this.watchers.keys())) {
      if (key.startsWith("tag:") && key.includes(canonical)) {
        this.detachWatcher(key);
        this.tagSyncRegistrations.delete(key);
      }
    }
    return this.store.deleteTagSource(parsed.scope, parsed.tag);
  }

  private listTagSources(input: { userId: string; readTags: string[] }): TagSourceInfo[] {
    if (!input.readTags || input.readTags.length === 0) return [];
    const parsed = resolveAuthorizedTags(input.userId, input.readTags, {
      maxTags: this.maxTagsPerSession,
      isWrite: false,
    });
    return this.store.listTagSources(parsed.map((t) => ({ scope: t.scope, tag: t.tag })));
  }

  private listTagDocs(input: { userId: string; readTags: string[] }): KnowledgeDocumentRecord[] {
    if (!input.readTags || input.readTags.length === 0) return [];
    const parsed = resolveAuthorizedTags(input.userId, input.readTags, {
      maxTags: this.maxTagsPerSession,
      isWrite: false,
    });
    return this.store.listTagDocuments(parsed.map((t) => ({ scope: t.scope, tag: t.tag })));
  }

  // =========================================================================
  // Unified Search, Context Building & Generic Tool Generation
  // =========================================================================

  /**
   * Lists metadata for authorized sources across `kb` and/or `tag` pools.
   */
  listAvailableSources(options: {
    kbs?: string[];
    userId?: string;
    readTags?: string[];
  }): Array<KbSourceInfo | TagSourceInfo> {
    const out: Array<KbSourceInfo | TagSourceInfo> = [];
    if (options.kbs && options.kbs.length > 0) {
      out.push(...this.store.listKbSources(validateAndDeduplicateKbIds(options.kbs)));
    }
    if (options.readTags && options.readTags.length > 0) {
      if (!options.userId) {
        throw new InvalidRequestError("userId is required when querying scoped tag knowledge bases");
      }
      out.push(...this.listTagSources({ userId: options.userId, readTags: options.readTags }));
    }
    return out;
  }

  /**
   * Executes a strictly whitelisted retrieval across explicit `kbs` and/or `readTags`.
   * Pools remain physically isolated: each pool is queried separately and optionally fused via RRF.
   */
  async search(options: KnowledgeSearchOptions): Promise<ScoredKnowledgeChunk[]> {
    const startedAt = Date.now();
    const limit = Math.max(1, options.limit ?? this.defaultLimit);
    const fallbackOnNoMatch =
      options.fallbackOnNoMatch ?? DEFAULT_KNOWLEDGE_DEFAULTS.fallbackOnNoMatch;
    const vectorSearch = options.vectorSearch ?? this.defaultVectorSearch;

    const kbIds = validateAndDeduplicateKbIds(options.kbs);
    let tagRefs: ScopedTagRef[] = [];
    if (options.readTags && options.readTags.length > 0) {
      if (!options.userId) {
        throw new InvalidRequestError("userId is required when searching scoped tag knowledge bases");
      }
      const parsed = resolveAuthorizedTags(options.userId, options.readTags, {
        maxTags: this.maxTagsPerSession,
        isWrite: false,
      });
      tagRefs = parsed.map((t) => ({ scope: t.scope, tag: t.tag }));
    }

    if (kbIds.length === 0 && tagRefs.length === 0) {
      return [];
    }

    const effectiveQuery = expandKnowledgeQuery(options.query, options.history);
    const rankedLists: ScoredKnowledgeChunk[][] = [];

    if (kbIds.length > 0) {
      const kbModes = new Set(this.store.listKbSources(kbIds).map((s) => s.mode));
      const allNonRag = kbModes.size > 0 && !kbModes.has("rag");
      const kbHits = allNonRag
        ? this.store.getKbChunks(kbIds, limit)
        : this.store.searchKbChunks({
            kbIds,
            query: effectiveQuery,
            limit,
            fallbackOnNoMatch,
          });
      if (kbHits.length > 0) rankedLists.push(kbHits);

      if (vectorSearch && !allNonRag && effectiveQuery) {
        try {
          const vec = await vectorSearch(effectiveQuery, limit, { pool: "kb", kbs: kbIds });
          if (vec && vec.length > 0) {
            rankedLists.push(
              vec.slice(0, limit).map((c, idx) => ({
                ...c,
                pool: "kb" as const,
                score: 1 / (idx + 1),
                matchedBy: ["vector" as const],
              }))
            );
          }
        } catch {
          // Fail-open on optional vector retriever errors
        }
      }
    }

    if (tagRefs.length > 0) {
      const tagModes = new Set(this.store.listTagSources(tagRefs).map((s) => s.mode));
      const allNonRag = tagModes.size > 0 && !tagModes.has("rag");
      const tagHits = allNonRag
        ? this.store.getTagChunks(tagRefs, limit)
        : this.store.searchTagChunks({
            tags: tagRefs,
            query: effectiveQuery,
            limit,
            fallbackOnNoMatch,
          });
      if (tagHits.length > 0) rankedLists.push(tagHits);

      if (vectorSearch && !allNonRag && effectiveQuery) {
        try {
          const vec = await vectorSearch(effectiveQuery, limit, { pool: "tag", scopes: tagRefs });
          if (vec && vec.length > 0) {
            rankedLists.push(
              vec.slice(0, limit).map((c, idx) => ({
                ...c,
                pool: "tag" as const,
                score: 1 / (idx + 1),
                matchedBy: ["vector" as const],
              }))
            );
          }
        } catch {
          // Fail-open on optional vector retriever errors
        }
      }
    }

    let results: ScoredKnowledgeChunk[];
    if (rankedLists.length === 0) {
      results = [];
    } else if (rankedLists.length === 1) {
      results = rankedLists[0].slice(0, limit);
    } else {
      results = fuseChunksRRF(rankedLists, limit);
    }

    const matchedKbs = Array.from(new Set(results.filter((r) => r.pool === "kb").map((r) => r.sourceId)));
    const matchedTags = Array.from(
      new Set(results.filter((r) => r.pool === "tag").flatMap((r) => r.tags ?? [r.sourceId]))
    );

    safeInvokeHook(this.onSearch, {
      userId: options.userId,
      query: options.query,
      kbs: kbIds,
      readTags: tagRefs.map(toCanonicalTag),
      matchedKbs,
      matchedTags,
      chunkCount: results.length,
      durationMs: Date.now() - startedAt,
    });

    return results;
  }

  /**
   * Builds a formatted, token-budgeted context block from authorized `kb` and/or `tag` sources.
   */
  async buildContext(options: KnowledgeBuildContextOptions): Promise<KnowledgeContextResult> {
    const kbIds = validateAndDeduplicateKbIds(options.kbs);
    let tagRefs: ScopedTagRef[] = [];
    if (options.readTags && options.readTags.length > 0) {
      if (!options.userId) {
        throw new InvalidRequestError("userId is required when building context with scoped tags");
      }
      tagRefs = resolveAuthorizedTags(options.userId, options.readTags, {
        maxTags: this.maxTagsPerSession,
        isWrite: false,
      }).map((t) => ({ scope: t.scope, tag: t.tag }));
    }

    const parts: string[] = [];
    if (options.prompt && options.prompt.trim().length > 0) {
      parts.push(options.prompt.trim());
    }

    let remainingBudget = options.maxTokens ?? this.defaultMaxTokens;
    const includeTOC = options.includeTOC ?? DEFAULT_KNOWLEDGE_DEFAULTS.includeTOC;

    if (includeTOC && (kbIds.length > 0 || tagRefs.length > 0)) {
      const outlineEntries = [
        ...(kbIds.length > 0 ? this.store.getKbOutline(kbIds, 60) : []),
        ...(tagRefs.length > 0 ? this.store.getTagOutline(tagRefs, 60) : []),
      ];
      const tocBlock = formatKnowledgeTOC(outlineEntries);
      if (tocBlock) {
        const tocTokens = this.tokenEstimator(tocBlock);
        if (remainingBudget === undefined || remainingBudget > tocTokens + 150) {
          parts.push(tocBlock);
          if (remainingBudget !== undefined) {
            remainingBudget -= tocTokens;
          }
        }
      }
    }

    const chunks = await this.search(options);
    const selectedChunks: ScoredKnowledgeChunk[] = [];
    const chunkSections: string[] = [];
    let chunksTokens = 0;

    for (const chunk of chunks) {
      const label = chunk.pool === "kb" ? `kb:${chunk.sourceId}` : chunk.sourceId;
      const section = `--- [Source: ${label} | ${chunk.heading}] ---\n${chunk.content}`;
      const cost = this.tokenEstimator(section);
      if (remainingBudget !== undefined && chunksTokens + cost > remainingBudget) {
        break;
      }
      selectedChunks.push(chunk);
      chunkSections.push(section);
      chunksTokens += cost;
    }

    if (chunkSections.length > 0) {
      parts.push("# Relevant Knowledge Context:\n" + chunkSections.join("\n\n"));
    }

    const systemPrompt = parts.join("\n\n");
    const matchedKbs = Array.from(
      new Set(selectedChunks.filter((c) => c.pool === "kb").map((c) => c.sourceId))
    );
    const matchedTags = Array.from(
      new Set(selectedChunks.filter((c) => c.pool === "tag").flatMap((c) => c.tags ?? [c.sourceId]))
    );

    return {
      systemPrompt,
      injectedTokens: this.tokenEstimator(systemPrompt),
      chunks: selectedChunks,
      matchedKbs,
      matchedTags,
    };
  }

  /**
   * Generates a generic, model-agnostic `ToolSpec` bound to a server-verified source whitelist.
   *
   * Security invariant: callers/models can only supply `{ query, sources? }`. `userId` and the
   * maximum authorized `kbs` / `readTags` are fixed server-side and strictly intersected at runtime.
   */
  createTool(options: KnowledgeToolOptions): ToolSpec {
    const allowedKbIds = validateAndDeduplicateKbIds(options.kbs);
    const allowedTagParsed =
      options.readTags && options.readTags.length > 0
        ? (() => {
            if (!options.userId) {
              throw new InvalidRequestError(
                "userId is required when creating a knowledge tool with scoped tags"
              );
            }
            return resolveAuthorizedTags(options.userId, options.readTags, {
              maxTags: this.maxTagsPerSession,
              isWrite: false,
            });
          })()
        : [];

    const allowedKbSet = new Set(allowedKbIds);
    const allowedTagMap = new Map<string, string>();
    for (const parsed of allowedTagParsed) {
      allowedTagMap.set(toCanonicalTag(parsed), parsed.raw);
    }

    const kbSources = allowedKbIds.length > 0 ? this.store.listKbSources(allowedKbIds) : [];
    const tagSources =
      allowedTagParsed.length > 0
        ? this.store.listTagSources(allowedTagParsed.map((t) => ({ scope: t.scope, tag: t.tag })))
        : [];

    const sourceLines: string[] = [];
    const enumValues: string[] = [];
    const kbSourceIdSet = new Set<string>();
    const tagSourceIdSet = new Set<string>();

    for (const src of kbSources) {
      const token = `kb:${src.id}`;
      kbSourceIdSet.add(token);
      enumValues.push(token);
      const desc = src.description || src.title || "Application knowledge base";
      sourceLines.push(`- ${token}: ${desc}`);
    }
    for (const kbId of allowedKbIds) {
      const token = `kb:${kbId}`;
      if (!kbSourceIdSet.has(token)) {
        enumValues.push(token);
      }
    }

    for (const src of tagSources) {
      tagSourceIdSet.add(src.canonicalTag);
      enumValues.push(src.canonicalTag);
      const desc = src.description || src.title || "Scoped knowledge tag";
      sourceLines.push(`- ${src.canonicalTag}: ${desc}`);
    }
    for (const canonical of allowedTagMap.keys()) {
      if (!tagSourceIdSet.has(canonical)) {
        enumValues.push(canonical);
      }
    }

    const baseDesc =
      options.description ??
      "Search authorized knowledge bases and return the most relevant grounded excerpts.";
    const description =
      sourceLines.length > 0
        ? `${baseDesc}\nAvailable sources:\n${sourceLines.join("\n")}`
        : baseDesc;

    const properties: Record<string, unknown> = {
      query: {
        type: "string",
        description: "Focused keywords or question to look up in the knowledge base.",
      },
    };
    if (enumValues.length > 0) {
      properties.sources = {
        type: "array",
        items: { type: "string", enum: enumValues },
        description: "Optional subset of available source IDs to narrow the search.",
      };
    }

    return {
      name: options.name ?? "query_knowledge",
      description,
      parameters: {
        type: "object",
        properties,
        required: ["query"],
      },
      execute: async (args) => {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) {
          return {
            matchedKbs: [],
            matchedTags: [],
            injectedTokens: 0,
            context: "",
            chunks: [],
          };
        }

        let targetKbs = allowedKbIds;
        let targetTags = Array.from(allowedTagMap.keys());

        if (Array.isArray(args.sources) && args.sources.length > 0) {
          const pickedKbs: string[] = [];
          const pickedTags: string[] = [];
          for (const rawSource of args.sources) {
            if (typeof rawSource !== "string") continue;
            const s = rawSource.trim();
            if (s.startsWith("kb:")) {
              const id = s.slice(3);
              if (allowedKbSet.has(id) && !pickedKbs.includes(id)) {
                pickedKbs.push(id);
              }
            } else if (allowedKbSet.has(s) && !pickedKbs.includes(s)) {
              pickedKbs.push(s);
            } else if (allowedTagMap.has(s) && !pickedTags.includes(s)) {
              pickedTags.push(s);
            }
          }
          // Strictly enforce intersection: if the caller asked only for unauthorized sources, return empty
          targetKbs = pickedKbs;
          targetTags = pickedTags;
        }

        if (targetKbs.length === 0 && targetTags.length === 0) {
          return {
            matchedKbs: [],
            matchedTags: [],
            injectedTokens: 0,
            context: "",
            chunks: [],
          };
        }

        const result = await this.buildContext({
          kbs: targetKbs.length > 0 ? targetKbs : undefined,
          userId: targetTags.length > 0 ? options.userId : undefined,
          readTags: targetTags.length > 0 ? targetTags : undefined,
          query,
          limit: options.limit ?? this.defaultLimit,
          maxTokens: options.maxTokens ?? this.defaultMaxTokens,
          fallbackOnNoMatch: options.fallbackOnNoMatch,
          vectorSearch: options.vectorSearch,
          includeTOC: false,
        });

        return {
          matchedKbs: result.matchedKbs,
          matchedTags: result.matchedTags,
          injectedTokens: result.injectedTokens,
          context: result.systemPrompt,
          chunks: result.chunks.map((c) => ({
            pool: c.pool,
            sourceId: c.sourceId,
            docId: c.docId,
            heading: c.heading,
            content: c.content,
            score: c.score,
          })),
        };
      },
    };
  }

  /**
   * Returns aggregate statistics across both isolated knowledge pools.
   */
  getStats(): KnowledgeStats {
    return this.store.getStats();
  }

  /**
   * Stops all active filesystem watchers without closing externally owned stores.
   */
  closeWatchers(): void {
    for (const handle of this.watchers.values()) {
      handle.close();
    }
    this.watchers.clear();
  }

  /**
   * Stops all filesystem watchers and releases store resources.
   */
  close(): void {
    this.closeWatchers();
    Promise.resolve(this.store.close()).catch(() => {});
  }
}
