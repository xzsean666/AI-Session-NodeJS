import { InvalidRequestError } from "../types/errors.js";
import type { KnowledgeToolOptions } from "../types/knowledge.js";
import type { ToolSpec } from "../types/session.js";
import {
  buildKnowledgeContext,
  resolveAuthorizedTags,
  toCanonicalTag,
  validateAndDeduplicateKbIds,
  type KnowledgeSearchDeps,
} from "./knowledge-search.js";

function emptyToolResult() {
  return {
    matchedKbs: [] as string[],
    matchedTags: [] as string[],
    injectedTokens: 0,
    context: "",
    chunks: [] as Array<{
      pool: "kb" | "tag";
      sourceId: string;
      docId: string;
      heading: string;
      content: string;
      score: number;
    }>,
  };
}

/**
 * Generates a generic, model-agnostic `ToolSpec` bound to a server-verified source whitelist.
 *
 * Security invariant: callers/models can only supply `{ query, sources? }`. `userId` and the
 * maximum authorized `kbs` / `readTags` are fixed server-side and strictly intersected at runtime.
 */
export function createKnowledgeTool(
  deps: KnowledgeSearchDeps,
  options: KnowledgeToolOptions
): ToolSpec {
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
            maxTags: deps.maxTagsPerSession,
            isWrite: false,
          });
        })()
      : [];

  const allowedKbSet = new Set(allowedKbIds);
  const allowedTagMap = new Map<string, string>();
  for (const parsed of allowedTagParsed) {
    allowedTagMap.set(toCanonicalTag(parsed), parsed.raw);
  }

  const kbSources = allowedKbIds.length > 0 ? deps.store.listKbSources(allowedKbIds) : [];
  const tagSources =
    allowedTagParsed.length > 0
      ? deps.store.listTagSources(allowedTagParsed.map((t) => ({ scope: t.scope, tag: t.tag })))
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
        return emptyToolResult();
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
        return emptyToolResult();
      }

      const result = await buildKnowledgeContext(deps, {
        kbs: targetKbs.length > 0 ? targetKbs : undefined,
        userId: targetTags.length > 0 ? options.userId : undefined,
        readTags: targetTags.length > 0 ? targetTags : undefined,
        query,
        limit: options.limit ?? deps.defaultLimit,
        maxTokens: options.maxTokens ?? deps.defaultMaxTokens,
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
