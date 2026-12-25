import { defaultTokenEstimator, type TokenEstimatorFn } from "../context/token-estimator.js";
import { parseScopedTag } from "../memory/tag-utils.js";
import type { IKnowledgeStore } from "../storage/knowledge-store-interface.js";
import { InvalidRequestError } from "../types/errors.js";
import {
  DEFAULT_KNOWLEDGE_DEFAULTS,
  type KbRegisterGroupsInput,
  type KbRegisterInput,
  type KbRouteOptions,
  type KbRouteResult,
  type KbSearchOptions,
  type KbSourceInfo,
  type KbUpsertDocumentInput,
  type KnowledgeBuildContextOptions,
  type KnowledgeChunkInput,
  type KnowledgeConfig,
  type KnowledgeContextResult,
  type KnowledgeDocumentRecord,
  type KnowledgeGroupsSyncResult,
  type KnowledgeMode,
  type KnowledgeSearchOptions,
  type KnowledgeStats,
  type KnowledgeSyncResult,
  type KnowledgeToolOptions,
  type ScopedTagRef,
  type ScoredKnowledgeChunk,
  type TagSearchOptions,
  type TagSourceInfo,
  type TagSyncDirectoryInput,
  type TagUpsertDocumentInput,
} from "../types/knowledge.js";
import type { ParsedScopedTag } from "../types/memory.js";
import type { ToolSpec } from "../types/session.js";
import type { KnowledgeSearchEvent } from "../types/telemetry.js";
import type { ExternalCacheService } from "./external-cache-service.js";
import { extractCodeSkeleton } from "./code-skeleton.js";
import type { KnowledgeFsAdapter, KnowledgeFsWatcherHandle } from "./fs-sync.js";
import { syncKnowledgeGroups } from "./knowledge-groups.js";
import { routeKnowledgeBases } from "./knowledge-router.js";
import {
  buildKnowledgeContext,
  normalizeKbId,
  resolveAuthorizedTags,
  searchKnowledge,
  toCanonicalTag,
  validateAndDeduplicateKbIds,
  type KnowledgeSearchDeps,
} from "./knowledge-search.js";
import { createKnowledgeTool } from "./knowledge-tool.js";
import { chunkMarkdown } from "./markdown-chunker.js";
import { hashKnowledgeContent } from "./query-utils.js";

interface ChunkBuildOptions {
  mode: KnowledgeMode;
  tokenEstimator: TokenEstimatorFn;
  maxSectionTokens: number;
  overlapTokens: number;
}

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
  options: ChunkBuildOptions
): { chunks: KnowledgeChunkInput[]; totalTokens: number } {
  const ext = getExtension(docId);
  const { mode, tokenEstimator, maxSectionTokens, overlapTokens } = options;

  let chunks: KnowledgeChunkInput[];
  if (mode === "skeleton" || ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".jsx") {
    const skeleton = mode === "full" ? content : extractCodeSkeleton(docId, content);
    chunks = [{ heading: docId, content: skeleton, tokens: tokenEstimator(`${docId}\n${skeleton}`) }];
  } else if (ext === ".md" || ext === ".markdown" || ext === ".txt" || !ext) {
    if (mode === "full") {
      chunks = [{ heading: docId, content, tokens: tokenEstimator(`${docId}\n${content}`) }];
    } else {
      const sections = chunkMarkdown(docId, content, {
        tokenEstimator,
        maxSectionTokens,
        overlapTokens,
      });
      chunks = sections.map((s) => ({ heading: s.heading, content: s.content, tokens: s.tokens }));
    }
  } else {
    chunks = [{ heading: docId, content, tokens: tokenEstimator(`${docId}\n${content}`) }];
  }

  return { chunks, totalTokens: chunks.reduce((sum, c) => sum + c.tokens, 0) };
}

function groupParsedTagsByScope(tags: ParsedScopedTag[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const t of tags) {
    const list = map.get(t.scope) ?? [];
    if (!list.includes(t.tag)) list.push(t.tag);
    map.set(t.scope, list);
  }
  return map;
}

export interface KnowledgeVectorSyncHooks {
  /** Called fail-open whenever chunks are upserted for a document. */
  upsert(input: {
    pool: "kb" | "tag";
    sourceId: string;
    docId: string;
    scope?: string;
    tags?: string[];
    chunks: KnowledgeChunkInput[];
  }): Promise<unknown> | unknown;
  /** Called fail-open whenever a document or source is deleted. */
  remove(input: {
    pool: "kb" | "tag";
    sourceId?: string;
    docId?: string;
    scope?: string;
  }): Promise<unknown> | unknown;
}

export interface KnowledgeServiceOptions extends KnowledgeConfig {
  /** Optional Node.js filesystem adapter (automatically injected by `ai-session`). */
  fsAdapter?: KnowledgeFsAdapter;
  /** Optional telemetry hook invoked after every search/buildContext call. */
  onSearch?: (event: KnowledgeSearchEvent) => void;
  /** Optional shared public external knowledge cache service (`client.knowledge.cache`). */
  externalCache?: ExternalCacheService;
  /** Optional fail-open vector index synchronization hooks (used by `AIClientOptions.keywordExpand`). */
  vectorSync?: KnowledgeVectorSyncHooks;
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
  /** Unified public external knowledge cache (`ai_ext_cache_*`: Tool/MCP results + verified `web_search`). */
  public readonly cache?: ExternalCacheService;
  private readonly fsAdapter?: KnowledgeFsAdapter;
  private readonly tokenEstimator: TokenEstimatorFn;
  private readonly defaultAllowSharedWrite: boolean;
  private readonly maxTagsPerSession: number;
  private readonly searchDeps: KnowledgeSearchDeps;
  private readonly vectorSync?: KnowledgeVectorSyncHooks;

  private readonly watchers = new Map<string, KnowledgeFsWatcherHandle>();
  private readonly kbRegistrations = new Map<string, KbRegisterInput>();
  private readonly kbAliases = new Map<string, string[]>();
  private readonly groupMembers = new Map<string, Set<string>>();

  /** Application-level named KB pool (`kb`), isolated from the `tag` pool. */
  public readonly kb: {
    register: (input: KbRegisterInput) => Promise<KnowledgeSyncResult>;
    registerGroups: (input: KbRegisterGroupsInput) => Promise<KnowledgeGroupsSyncResult>;
    route: (options: KbRouteOptions) => Promise<KbRouteResult>;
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
    this.cache = options.externalCache;
    this.vectorSync = options.vectorSync;
    this.fsAdapter = options.fsAdapter ?? KnowledgeService.defaultFsAdapter;
    this.tokenEstimator = options.tokenEstimator ?? defaultTokenEstimator;
    this.defaultAllowSharedWrite =
      options.allowSharedWrite ?? DEFAULT_KNOWLEDGE_DEFAULTS.allowSharedWrite;
    this.maxTagsPerSession =
      options.maxTagsPerSession ?? DEFAULT_KNOWLEDGE_DEFAULTS.maxTagsPerSession;
    this.searchDeps = {
      store: this.store,
      tokenEstimator: this.tokenEstimator,
      defaultLimit: options.defaultLimit ?? DEFAULT_KNOWLEDGE_DEFAULTS.limit,
      defaultMaxTokens: options.defaultMaxTokens,
      maxTagsPerSession: this.maxTagsPerSession,
      defaultVectorSearch: options.vectorSearch,
      defaultTransformQuery: options.transformQuery,
      onSearch: options.onSearch,
    };

    this.kb = {
      register: (input) => this.registerKb(input),
      registerGroups: (input) => this.registerKbGroups(input),
      route: (opts) => this.routeKbs(opts),
      upsert: (input) => this.upsertKbDoc(input),
      sync: (kbId) => this.syncKb(kbId),
      deleteDoc: (kbId, docId) => {
        const normalized = normalizeKbId(kbId);
        const deleted = this.store.deleteKbDocument(normalized, docId);
        if (deleted) this.notifyVectorRemove({ pool: "kb", sourceId: normalized, docId });
        return deleted;
      },
      delete: (kbId) => this.deleteKb(kbId),
      getSource: (kbId) => this.store.getKbSource(normalizeKbId(kbId)),
      listSources: (kbIds) =>
        this.store.listKbSources(kbIds ? validateAndDeduplicateKbIds(kbIds) : undefined),
      listDocs: (kbId) => this.store.listKbDocuments(normalizeKbId(kbId)),
      search: (opts) => this.search({ kbs: opts.kbs, query: opts.query, history: opts.history, limit: opts.limit, fallbackOnNoMatch: opts.fallbackOnNoMatch, vectorSearch: opts.vectorSearch, transformQuery: opts.transformQuery }),
      buildContext: (opts) => this.buildContext({ kbs: opts.kbs, query: opts.query, history: opts.history, limit: opts.limit, fallbackOnNoMatch: opts.fallbackOnNoMatch, vectorSearch: opts.vectorSearch, transformQuery: opts.transformQuery, prompt: opts.prompt, maxTokens: opts.maxTokens, includeTOC: opts.includeTOC }),
    };

    this.tag = {
      upsert: (input) => this.upsertTagDoc(input),
      syncDirectory: (input) => this.syncTagDirectory(input),
      deleteDoc: (input) => this.deleteTagDoc(input),
      deleteTag: (input) => this.deleteTag(input),
      listSources: (input) => this.listTagSources(input),
      listDocs: (input) => this.listTagDocs(input),
      search: (opts) => this.search({ userId: opts.userId, readTags: opts.readTags, query: opts.query, history: opts.history, limit: opts.limit, fallbackOnNoMatch: opts.fallbackOnNoMatch, vectorSearch: opts.vectorSearch, transformQuery: opts.transformQuery }),
      buildContext: (opts) => this.buildContext({ userId: opts.userId, readTags: opts.readTags, query: opts.query, history: opts.history, limit: opts.limit, fallbackOnNoMatch: opts.fallbackOnNoMatch, vectorSearch: opts.vectorSearch, transformQuery: opts.transformQuery, prompt: opts.prompt, maxTokens: opts.maxTokens, includeTOC: opts.includeTOC }),
    };
  }

  private resolveChunkOptions(
    input: {
      mode?: KnowledgeMode;
      tokenEstimator?: TokenEstimatorFn;
      maxSectionTokens?: number;
      overlapTokens?: number;
    },
    fallbackMode: KnowledgeMode = DEFAULT_KNOWLEDGE_DEFAULTS.mode
  ): ChunkBuildOptions {
    return {
      mode: input.mode ?? fallbackMode,
      tokenEstimator: input.tokenEstimator ?? this.tokenEstimator,
      maxSectionTokens: input.maxSectionTokens ?? DEFAULT_KNOWLEDGE_DEFAULTS.maxSectionTokens,
      overlapTokens: input.overlapTokens ?? DEFAULT_KNOWLEDGE_DEFAULTS.overlapTokens,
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
    const handle = this.fsAdapter?.watch(targetPath, debounceMs, onChange);
    if (handle) this.watchers.set(key, handle);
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

    const chunkOpts = this.resolveChunkOptions(input);
    this.kbRegistrations.set(kbId, { ...input, id: kbId, mode: chunkOpts.mode });

    this.store.upsertKbSource({
      id: kbId,
      title: input.title,
      description: input.description,
      mode: chunkOpts.mode,
      sourcePath: input.path ? this.requireFsAdapter().resolvePath(input.path) : undefined,
    });

    if (input.path) {
      const result = await this.syncKbFromPath(kbId, input, chunkOpts);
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
          if (typeof fileContent === "string") virtualFiles.push({ docId, content: fileContent });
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
      if (!input.forceReindex && prev && prev.contentHash === hash) continue;
      const { chunks, totalTokens } = buildChunksForContent(vf.docId, vf.content, chunkOpts);
      this.store.upsertKbDocument({ kbId, docId: vf.docId, contentHash: hash, tokens: totalTokens, chunks });
      this.notifyVectorUpsert({ pool: "kb", sourceId: kbId, docId: vf.docId, chunks });
      updatedFiles++;
    }

    let deletedFiles = 0;
    for (const existing of existingDocs) {
      if (!nextDocIds.has(existing.docId)) {
        this.store.deleteKbDocument(kbId, existing.docId);
        this.notifyVectorRemove({ pool: "kb", sourceId: kbId, docId: existing.docId });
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
    chunkOpts: ChunkBuildOptions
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
      if (!input.forceReindex && prev && prev.mtime === file.mtime && prev.size === file.size) continue;

      const { content, hash } = fsAdapter.readFile(file.absPath);
      const { chunks, totalTokens } = buildChunksForContent(file.relPath, content, chunkOpts);
      this.store.upsertKbDocument({
        kbId,
        docId: file.relPath,
        contentHash: hash,
        mtime: file.mtime,
        size: file.size,
        tokens: totalTokens,
        chunks,
      });
      this.notifyVectorUpsert({ pool: "kb", sourceId: kbId, docId: file.relPath, chunks });
      updatedFiles++;
    }

    let deletedFiles = 0;
    for (const docId of existingDocs.keys()) {
      if (!currentSet.has(docId)) {
        this.store.deleteKbDocument(kbId, docId);
        this.notifyVectorRemove({ pool: "kb", sourceId: kbId, docId });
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
    const chunkOpts = this.resolveChunkOptions(
      input,
      this.store.getKbSource(kbId)?.mode ?? DEFAULT_KNOWLEDGE_DEFAULTS.mode
    );
    if (!this.store.getKbSource(kbId)) {
      this.store.upsertKbSource({ id: kbId, mode: chunkOpts.mode });
    }
    const { chunks, totalTokens } = buildChunksForContent(input.docId, input.content, chunkOpts);
    this.store.upsertKbDocument({
      kbId,
      docId: input.docId,
      title: input.title,
      contentHash: hashKnowledgeContent(input.content),
      tokens: totalTokens,
      metadata: input.metadata,
      chunks,
    });
    this.notifyVectorUpsert({ pool: "kb", sourceId: kbId, docId: input.docId, chunks });
    return this.store.getKbDocument(kbId, input.docId)!;
  }

  private async registerKbGroups(
    input: KbRegisterGroupsInput
  ): Promise<KnowledgeGroupsSyncResult> {
    const fsAdapter = this.requireFsAdapter();
    const deps = {
      fsAdapter,
      registerKb: (reg: KbRegisterInput) => this.registerKb(reg),
      deleteKb: (kbId: string) => this.deleteKb(kbId),
      setAliases: (kbId: string, aliases: string[]) => this.kbAliases.set(kbId, aliases),
      deleteAliases: (kbId: string) => this.kbAliases.delete(kbId),
      groupMembers: this.groupMembers,
    };
    const result = await syncKnowledgeGroups(deps, input);
    if (input.watch) {
      const maxDepth = Math.max(1, Math.min(6, Math.floor(input.depth ?? 1)));
      const rootKey = `group:${result.rootPath}\0${input.prefix?.trim() ?? ""}\0${input.layout ?? "auto"}\0${maxDepth}`;
      this.attachWatcher(
        rootKey,
        result.rootPath,
        input.watchDebounceMs ?? DEFAULT_KNOWLEDGE_DEFAULTS.watchDebounceMs,
        () => {
          syncKnowledgeGroups(deps, { ...input, watch: false }).catch(() => {});
        }
      );
    }
    return result;
  }

  private async routeKbs(options: KbRouteOptions): Promise<KbRouteResult> {
    const allowedIds = options.kbs ? validateAndDeduplicateKbIds(options.kbs) : undefined;
    const sources = this.store.listKbSources(allowedIds);
    return routeKnowledgeBases(sources, options, this.kbAliases);
  }

  private deleteKb(kbId: string): boolean {
    const normalized = normalizeKbId(kbId);
    this.detachWatcher(`kb:${normalized}`);
    this.kbRegistrations.delete(normalized);
    this.kbAliases.delete(normalized);
    const deleted = this.store.deleteKb(normalized);
    if (deleted) this.notifyVectorRemove({ pool: "kb", sourceId: normalized });
    return deleted;
  }

  private notifyVectorUpsert(input: {
    pool: "kb" | "tag";
    sourceId: string;
    docId: string;
    scope?: string;
    tags?: string[];
    chunks: KnowledgeChunkInput[];
  }): void {
    if (!this.vectorSync) return;
    try {
      const res = this.vectorSync.upsert(input);
      if (res && typeof (res as Promise<unknown>).catch === "function") {
        (res as Promise<unknown>).catch(() => {});
      }
    } catch {
      // fail-open
    }
  }

  private notifyVectorRemove(input: {
    pool: "kb" | "tag";
    sourceId?: string;
    docId?: string;
    scope?: string;
  }): void {
    if (!this.vectorSync) return;
    try {
      const res = this.vectorSync.remove(input);
      if (res && typeof (res as Promise<unknown>).catch === "function") {
        (res as Promise<unknown>).catch(() => {});
      }
    } catch {
      // fail-open
    }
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

    const chunkOpts = this.resolveChunkOptions(input);
    const { chunks, totalTokens } = buildChunksForContent(input.docId, input.content, chunkOpts);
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
          mode: chunkOpts.mode,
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
      this.notifyVectorUpsert({
        pool: "tag",
        sourceId: `${scope}:${tags[0]}`,
        scope,
        tags: tags.map((tag) => `${scope}:${tag}`),
        docId: input.docId,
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

    const chunkOpts = this.resolveChunkOptions(input);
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
          mode: chunkOpts.mode,
          sourcePath: resolvedPath,
        });
      }

      const refs: ScopedTagRef[] = tags.map((tag) => ({ scope, tag }));
      const existingDocs = new Map(this.store.listTagDocuments(refs).map((d) => [d.docId, d]));
      const currentSet = new Set<string>();

      for (const file of files) {
        currentSet.add(file.relPath);
        const prev = existingDocs.get(file.relPath);
        if (!input.forceReindex && prev && prev.mtime === file.mtime && prev.size === file.size) continue;

        const { content, hash } = fsAdapter.readFile(file.absPath);
        const { chunks, totalTokens } = buildChunksForContent(file.relPath, content, chunkOpts);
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
        this.notifyVectorUpsert({
          pool: "tag",
          sourceId: `${scope}:${tags[0]}`,
          scope,
          tags: tags.map((tag) => `${scope}:${tag}`),
          docId: file.relPath,
          chunks,
        });
        updatedFiles++;
      }

      for (const docId of existingDocs.keys()) {
        if (!currentSet.has(docId)) {
          this.store.deleteTagDocument(scope, docId, tags);
          this.notifyVectorRemove({ pool: "tag", scope, docId });
          deletedFiles++;
        }
      }

      totalChunks += this.store.listTagSources(refs).reduce((sum, s) => sum + s.chunkCount, 0);
    }

    const watcherKey = `tag:${parsedTags.map((t) => toCanonicalTag(t)).sort().join(",")}`;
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
    if (input.tags !== undefined && input.tags.length === 0) return false;
    if (input.tags === undefined) {
      const userScope = parseScopedTag("default", input.userId).scope;
      const deleted = this.store.deleteTagDocument(userScope, input.docId);
      if (deleted) this.notifyVectorRemove({ pool: "tag", scope: userScope, docId: input.docId });
      return deleted;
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
        this.notifyVectorRemove({ pool: "tag", scope, docId: input.docId });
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
      if (key.startsWith("tag:") && key.slice("tag:".length).split(",").includes(canonical)) {
        this.detachWatcher(key);
      }
    }
    const deleted = this.store.deleteTagSource(parsed.scope, parsed.tag);
    if (deleted) {
      this.notifyVectorRemove({ pool: "tag", sourceId: canonical, scope: parsed.scope });
    }
    return deleted;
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
    return searchKnowledge(this.searchDeps, options);
  }

  /**
   * Builds a formatted, token-budgeted context block from authorized `kb` and/or `tag` sources.
   */
  async buildContext(options: KnowledgeBuildContextOptions): Promise<KnowledgeContextResult> {
    return buildKnowledgeContext(this.searchDeps, options);
  }

  /**
   * Generates a generic, model-agnostic `ToolSpec` bound to a server-verified source whitelist.
   *
   * Security invariant: callers/models can only supply `{ query, sources? }`. `userId` and the
   * maximum authorized `kbs` / `readTags` are fixed server-side and strictly intersected at runtime.
   */
  createTool(options: KnowledgeToolOptions): ToolSpec {
    return createKnowledgeTool(this.searchDeps, options);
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
