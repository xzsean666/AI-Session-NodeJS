import { InvalidRequestError } from "../types/errors.js";
import type { IKnowledgeStore } from "./knowledge-store-interface.js";
import type {
  KbDocumentWriteInput,
  KbSourceInfo,
  KbSourceWriteInput,
  KnowledgeChunkRecord,
  KnowledgeDocumentRecord,
  KnowledgeMode,
  KnowledgeStats,
  ScopedTagRef,
  ScoredKnowledgeChunk,
  TagDocumentWriteInput,
  TagSourceInfo,
  TagSourceWriteInput,
} from "../types/knowledge.js";
import { scoreChunksLexically } from "../knowledge/query-utils.js";

interface StoredKbSource {
  id: string;
  title?: string;
  description?: string;
  mode: KnowledgeMode;
  sourcePath?: string;
  createdAt: number;
  updatedAt: number;
}

interface StoredKbDoc {
  kbId: string;
  docId: string;
  title?: string;
  contentHash: string;
  mtime?: number;
  size?: number;
  tokens: number;
  metadata?: Record<string, unknown>;
  updatedAt: number;
  chunks: KnowledgeChunkRecord[];
}

interface StoredTagSource {
  scope: string;
  tag: string;
  title?: string;
  description?: string;
  mode: KnowledgeMode;
  sourcePath?: string;
  createdAt: number;
  updatedAt: number;
}

interface StoredTagDoc {
  scope: string;
  tags: string[];
  docId: string;
  title?: string;
  contentHash: string;
  mtime?: number;
  size?: number;
  tokens: number;
  metadata?: Record<string, unknown>;
  updatedAt: number;
  chunks: KnowledgeChunkRecord[];
}

function tagKey(scope: string, tag: string): string {
  return `${scope}\0${tag}`;
}

function docKey(scopeOrKb: string, docId: string): string {
  return `${scopeOrKb}\0${docId}`;
}

/**
 * Pure runtime-agnostic in-memory implementation of `IKnowledgeStore`.
 * Keeps `kb` and `tag` pools in completely separate Maps with strict whitelist filtering.
 */
export class InMemoryKnowledgeStore implements IKnowledgeStore {
  // Pool 1: Application KB pool
  private kbSources = new Map<string, StoredKbSource>();
  private kbDocs = new Map<string, StoredKbDoc>();

  // Pool 2: Multi-tenant Scoped Tag pool
  private tagSources = new Map<string, StoredTagSource>();
  private tagDocs = new Map<string, StoredTagDoc>();

  init(): void {
    // no-op for in-memory store
  }

  close(): void {
    // no-op for in-memory store
  }

  // =========================================================================
  // Application KB Pool (`kb`)
  // =========================================================================

  upsertKbSource(input: KbSourceWriteInput): void {
    const now = input.updatedAt ?? Date.now();
    const existing = this.kbSources.get(input.id);
    this.kbSources.set(input.id, {
      id: input.id,
      title: input.title ?? existing?.title,
      description: input.description ?? existing?.description,
      mode: input.mode,
      sourcePath: input.sourcePath ?? existing?.sourcePath,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
  }

  getKbSource(kbId: string): KbSourceInfo | null {
    const src = this.kbSources.get(kbId);
    if (!src) return null;
    let docCount = 0;
    let chunkCount = 0;
    for (const doc of this.kbDocs.values()) {
      if (doc.kbId === kbId) {
        docCount++;
        chunkCount += doc.chunks.length;
      }
    }
    return {
      pool: "kb",
      id: src.id,
      title: src.title,
      description: src.description,
      mode: src.mode,
      sourcePath: src.sourcePath,
      docCount,
      chunkCount,
      updatedAt: src.updatedAt,
    };
  }

  listKbSources(kbIds?: string[]): KbSourceInfo[] {
    const allowed = kbIds ? new Set(kbIds) : undefined;
    const result: KbSourceInfo[] = [];
    for (const id of this.kbSources.keys()) {
      if (allowed && !allowed.has(id)) continue;
      const info = this.getKbSource(id);
      if (info) result.push(info);
    }
    return result.sort((a, b) => a.id.localeCompare(b.id));
  }

  deleteKb(kbId: string): boolean {
    let deleted = this.kbSources.delete(kbId);
    for (const [key, doc] of this.kbDocs.entries()) {
      if (doc.kbId === kbId) {
        this.kbDocs.delete(key);
        deleted = true;
      }
    }
    return deleted;
  }

  upsertKbDocument(input: KbDocumentWriteInput): void {
    const now = input.updatedAt ?? Date.now();
    if (!this.kbSources.has(input.kbId)) {
      this.upsertKbSource({ id: input.kbId, mode: "rag", updatedAt: now });
    }
    const chunks: KnowledgeChunkRecord[] = input.chunks.map((c, idx) => ({
      id: `${input.kbId}:${input.docId}:${idx}`,
      pool: "kb",
      sourceId: input.kbId,
      docId: input.docId,
      heading: c.heading,
      content: c.content,
      tokens: c.tokens,
    }));
    this.kbDocs.set(docKey(input.kbId, input.docId), {
      kbId: input.kbId,
      docId: input.docId,
      title: input.title,
      contentHash: input.contentHash,
      mtime: input.mtime,
      size: input.size,
      tokens: input.tokens,
      metadata: input.metadata ? structuredClone(input.metadata) : undefined,
      updatedAt: now,
      chunks,
    });
  }

  getKbDocument(kbId: string, docId: string): KnowledgeDocumentRecord | null {
    const doc = this.kbDocs.get(docKey(kbId, docId));
    if (!doc) return null;
    return {
      pool: "kb",
      sourceId: doc.kbId,
      docId: doc.docId,
      title: doc.title,
      contentHash: doc.contentHash,
      mtime: doc.mtime,
      size: doc.size,
      tokens: doc.tokens,
      metadata: doc.metadata ? structuredClone(doc.metadata) : undefined,
      updatedAt: doc.updatedAt,
    };
  }

  listKbDocuments(kbId: string): KnowledgeDocumentRecord[] {
    const result: KnowledgeDocumentRecord[] = [];
    for (const doc of this.kbDocs.values()) {
      if (doc.kbId !== kbId) continue;
      result.push({
        pool: "kb",
        sourceId: doc.kbId,
        docId: doc.docId,
        title: doc.title,
        contentHash: doc.contentHash,
        mtime: doc.mtime,
        size: doc.size,
        tokens: doc.tokens,
        metadata: doc.metadata ? structuredClone(doc.metadata) : undefined,
        updatedAt: doc.updatedAt,
      });
    }
    return result.sort((a, b) => a.docId.localeCompare(b.docId));
  }

  deleteKbDocument(kbId: string, docId: string): boolean {
    return this.kbDocs.delete(docKey(kbId, docId));
  }

  private collectKbChunks(kbIds: string[]): KnowledgeChunkRecord[] {
    if (kbIds.length === 0) return [];
    const allowed = new Set(kbIds);
    const out: KnowledgeChunkRecord[] = [];
    for (const doc of this.kbDocs.values()) {
      if (!allowed.has(doc.kbId)) continue;
      for (const c of doc.chunks) {
        out.push(c);
      }
    }
    return out;
  }

  searchKbChunks(options: {
    kbIds: string[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }): ScoredKnowledgeChunk[] {
    const candidates = this.collectKbChunks(options.kbIds);
    return scoreChunksLexically(candidates, options.query, options.limit, {
      fallbackOnNoMatch: options.fallbackOnNoMatch,
    });
  }

  getKbChunks(kbIds: string[], limit: number): ScoredKnowledgeChunk[] {
    return this.collectKbChunks(kbIds)
      .slice(0, limit)
      .map((c) => ({ ...c, score: 1, matchedBy: ["direct"] }));
  }

  getKbOutline(
    kbIds: string[],
    limit: number = 100
  ): Array<{ sourceId: string; docId: string; heading: string }> {
    if (kbIds.length === 0) return [];
    const allowed = new Set(kbIds);
    const out: Array<{ sourceId: string; docId: string; heading: string }> = [];
    for (const doc of this.kbDocs.values()) {
      if (!allowed.has(doc.kbId)) continue;
      for (const c of doc.chunks) {
        out.push({ sourceId: doc.kbId, docId: doc.docId, heading: c.heading });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  // =========================================================================
  // Multi-Tenant Scoped Tag Pool (`tag`)
  // =========================================================================

  upsertTagSource(input: TagSourceWriteInput): void {
    const now = input.updatedAt ?? Date.now();
    const key = tagKey(input.scope, input.tag);
    const existing = this.tagSources.get(key);
    this.tagSources.set(key, {
      scope: input.scope,
      tag: input.tag,
      title: input.title ?? existing?.title,
      description: input.description ?? existing?.description,
      mode: input.mode,
      sourcePath: input.sourcePath ?? existing?.sourcePath,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
  }

  getTagSource(scope: string, tag: string): TagSourceInfo | null {
    const src = this.tagSources.get(tagKey(scope, tag));
    if (!src) return null;
    let docCount = 0;
    let chunkCount = 0;
    for (const doc of this.tagDocs.values()) {
      if (doc.scope === scope && doc.tags.includes(tag)) {
        docCount++;
        chunkCount += doc.chunks.length;
      }
    }
    return {
      pool: "tag",
      scope: src.scope,
      tag: src.tag,
      canonicalTag: `${src.scope}:${src.tag}`,
      title: src.title,
      description: src.description,
      mode: src.mode,
      sourcePath: src.sourcePath,
      docCount,
      chunkCount,
      updatedAt: src.updatedAt,
    };
  }

  listTagSources(tags: ScopedTagRef[]): TagSourceInfo[] {
    if (tags.length === 0) return [];
    const seen = new Set<string>();
    const result: TagSourceInfo[] = [];
    for (const ref of tags) {
      const k = tagKey(ref.scope, ref.tag);
      if (seen.has(k)) continue;
      seen.add(k);
      const info = this.getTagSource(ref.scope, ref.tag);
      if (info) result.push(info);
    }
    return result.sort((a, b) => a.canonicalTag.localeCompare(b.canonicalTag));
  }

  deleteTagSource(scope: string, tag: string): boolean {
    let deleted = this.tagSources.delete(tagKey(scope, tag));
    for (const [key, doc] of this.tagDocs.entries()) {
      if (doc.scope !== scope) continue;
      if (!doc.tags.includes(tag)) continue;
      doc.tags = doc.tags.filter((t) => t !== tag);
      for (const c of doc.chunks) {
        c.tags = doc.tags.map((t) => `${scope}:${t}`);
        if (c.tags.length > 0) {
          c.sourceId = c.tags[0];
        }
      }
      if (doc.tags.length === 0) {
        this.tagDocs.delete(key);
      }
      deleted = true;
    }
    return deleted;
  }

  upsertTagDocument(input: TagDocumentWriteInput): void {
    const now = input.updatedAt ?? Date.now();
    const uniqueTags = Array.from(new Set(input.tags));
    if (uniqueTags.length === 0) return;

    const key = docKey(input.scope, input.docId);
    const existing = this.tagDocs.get(key);
    if (existing) {
      const nextTagSet = new Set(uniqueTags);
      if (existing.tags.some((t) => !nextTagSet.has(t))) {
        throw new InvalidRequestError(
          `Document "${input.docId}" in scope "${input.scope}" is already associated with other tags; refusing cross-tag overwrite.`
        );
      }
    }

    for (const tag of uniqueTags) {
      if (!this.tagSources.has(tagKey(input.scope, tag))) {
        this.upsertTagSource({ scope: input.scope, tag, mode: "rag", updatedAt: now });
      }
    }

    const canonicalTags = uniqueTags.map((t) => `${input.scope}:${t}`);
    const chunks: KnowledgeChunkRecord[] = input.chunks.map((c, idx) => ({
      id: `${input.scope}:${input.docId}:${idx}`,
      pool: "tag",
      sourceId: canonicalTags[0],
      scope: input.scope,
      tags: [...canonicalTags],
      docId: input.docId,
      heading: c.heading,
      content: c.content,
      tokens: c.tokens,
    }));

    this.tagDocs.set(docKey(input.scope, input.docId), {
      scope: input.scope,
      tags: uniqueTags,
      docId: input.docId,
      title: input.title,
      contentHash: input.contentHash,
      mtime: input.mtime,
      size: input.size,
      tokens: input.tokens,
      metadata: input.metadata ? structuredClone(input.metadata) : undefined,
      updatedAt: now,
      chunks,
    });
  }

  getTagDocument(scope: string, docId: string): KnowledgeDocumentRecord | null {
    const doc = this.tagDocs.get(docKey(scope, docId));
    if (!doc) return null;
    const canonicalTags = doc.tags.map((t) => `${doc.scope}:${t}`);
    return {
      pool: "tag",
      sourceId: canonicalTags[0] ?? doc.scope,
      scope: doc.scope,
      tags: canonicalTags,
      docId: doc.docId,
      title: doc.title,
      contentHash: doc.contentHash,
      mtime: doc.mtime,
      size: doc.size,
      tokens: doc.tokens,
      metadata: doc.metadata ? structuredClone(doc.metadata) : undefined,
      updatedAt: doc.updatedAt,
    };
  }

  listTagDocuments(tags: ScopedTagRef[]): KnowledgeDocumentRecord[] {
    if (tags.length === 0) return [];
    const allowedMap = new Map<string, Set<string>>();
    for (const ref of tags) {
      let set = allowedMap.get(ref.scope);
      if (!set) {
        set = new Set();
        allowedMap.set(ref.scope, set);
      }
      set.add(ref.tag);
    }

    const result: KnowledgeDocumentRecord[] = [];
    for (const doc of this.tagDocs.values()) {
      const allowedTags = allowedMap.get(doc.scope);
      if (!allowedTags) continue;
      // Only expose authorized tags to prevent leaking private tag names on multi-tag documents
      const authorizedTags = doc.tags
        .filter((t) => allowedTags.has(t))
        .map((t) => `${doc.scope}:${t}`);
      if (authorizedTags.length === 0) continue;
      result.push({
        pool: "tag",
        sourceId: authorizedTags[0],
        scope: doc.scope,
        tags: authorizedTags,
        docId: doc.docId,
        title: doc.title,
        contentHash: doc.contentHash,
        mtime: doc.mtime,
        size: doc.size,
        tokens: doc.tokens,
        metadata: doc.metadata ? structuredClone(doc.metadata) : undefined,
        updatedAt: doc.updatedAt,
      });
    }
    return result.sort((a, b) => a.docId.localeCompare(b.docId));
  }

  deleteTagDocument(scope: string, docId: string, tags?: string[]): boolean {
    if (tags !== undefined && tags.length === 0) {
      return false;
    }
    const key = docKey(scope, docId);
    const doc = this.tagDocs.get(key);
    if (!doc) return false;

    if (tags === undefined) {
      return this.tagDocs.delete(key);
    }

    const toRemove = new Set(tags);
    const before = doc.tags.length;
    doc.tags = doc.tags.filter((t) => !toRemove.has(t));
    if (doc.tags.length === before) return false;

    if (doc.tags.length === 0) {
      return this.tagDocs.delete(key);
    }

    const canonicalTags = doc.tags.map((t) => `${scope}:${t}`);
    for (const c of doc.chunks) {
      c.tags = [...canonicalTags];
      c.sourceId = canonicalTags[0];
    }
    return true;
  }

  private collectTagChunks(tags: ScopedTagRef[]): KnowledgeChunkRecord[] {
    if (tags.length === 0) return [];
    const allowedMap = new Map<string, Set<string>>();
    for (const ref of tags) {
      let set = allowedMap.get(ref.scope);
      if (!set) {
        set = new Set();
        allowedMap.set(ref.scope, set);
      }
      set.add(ref.tag);
    }

    const out: KnowledgeChunkRecord[] = [];
    for (const doc of this.tagDocs.values()) {
      const allowedTags = allowedMap.get(doc.scope);
      if (!allowedTags) continue;
      const matchedTag = doc.tags.find((t) => allowedTags.has(t));
      if (!matchedTag) continue;
      const matchedCanonical = `${doc.scope}:${matchedTag}`;
      for (const c of doc.chunks) {
        out.push({
          ...c,
          sourceId: matchedCanonical,
          tags: doc.tags
            .filter((t) => allowedTags.has(t))
            .map((t) => `${doc.scope}:${t}`),
        });
      }
    }
    return out;
  }

  searchTagChunks(options: {
    tags: ScopedTagRef[];
    query: string;
    limit: number;
    fallbackOnNoMatch?: boolean;
  }): ScoredKnowledgeChunk[] {
    const candidates = this.collectTagChunks(options.tags);
    return scoreChunksLexically(candidates, options.query, options.limit, {
      fallbackOnNoMatch: options.fallbackOnNoMatch,
    });
  }

  getTagChunks(tags: ScopedTagRef[], limit: number): ScoredKnowledgeChunk[] {
    return this.collectTagChunks(tags)
      .slice(0, limit)
      .map((c) => ({ ...c, score: 1, matchedBy: ["direct"] }));
  }

  getTagOutline(
    tags: ScopedTagRef[],
    limit: number = 100
  ): Array<{ sourceId: string; docId: string; heading: string }> {
    if (tags.length === 0) return [];
    const allowedMap = new Map<string, Set<string>>();
    for (const ref of tags) {
      let set = allowedMap.get(ref.scope);
      if (!set) {
        set = new Set();
        allowedMap.set(ref.scope, set);
      }
      set.add(ref.tag);
    }

    const out: Array<{ sourceId: string; docId: string; heading: string }> = [];
    for (const doc of this.tagDocs.values()) {
      const allowedTags = allowedMap.get(doc.scope);
      if (!allowedTags) continue;
      const matchedTag = doc.tags.find((t) => allowedTags.has(t));
      if (!matchedTag) continue;
      const sourceId = `${doc.scope}:${matchedTag}`;
      for (const c of doc.chunks) {
        out.push({ sourceId, docId: doc.docId, heading: c.heading });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  getStats(): KnowledgeStats {
    let kbChunks = 0;
    for (const doc of this.kbDocs.values()) {
      kbChunks += doc.chunks.length;
    }
    let tagChunks = 0;
    for (const doc of this.tagDocs.values()) {
      tagChunks += doc.chunks.length;
    }
    return {
      kb: {
        sources: this.kbSources.size,
        docs: this.kbDocs.size,
        chunks: kbChunks,
        hasFTS5: false,
      },
      tag: {
        sources: this.tagSources.size,
        docs: this.tagDocs.size,
        chunks: tagChunks,
        tags: this.tagSources.size,
        hasFTS5: false,
      },
    };
  }
}
