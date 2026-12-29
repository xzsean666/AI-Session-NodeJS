/**
 * `ai-session/core`
 * Runtime-agnostic exports free of `node:sqlite`, `node:fs`, and `node:module`.
 * Ideal for Cloudflare Workers, Deno, Bun Edge, and custom storage adapters.
 */

export const VERSION = "1.0.0";

// Types & Errors
export * from "./types/message.js";
export * from "./types/session.js";
export * from "./types/provider.js";
export * from "./types/errors.js";
export * from "./types/memory.js";
export * from "./types/knowledge.js";
export * from "./types/external-cache.js";
export * from "./types/session-recall.js";
export * from "./types/telemetry.js";
export * from "./telemetry/otel.js";

// Runtime-agnostic Storage
export * from "./storage/storage.js";
export * from "./storage/memory-storage.js";
export * from "./storage/cached-storage.js";
export * from "./storage/redis-storage.js";
export * from "./storage/d1-storage.js";
export * from "./storage/postgres-storage.js";
export * from "./storage/memory-storage-interface.js";
export * from "./storage/memory-store-inmemory.js";
export * from "./storage/d1-memory-store.js";
export * from "./storage/postgres-memory-store.js";
export * from "./storage/knowledge-store-interface.js";
export * from "./storage/knowledge-store-inmemory.js";
export * from "./storage/d1-knowledge-store.js";
export * from "./storage/postgres-knowledge-store.js";
export * from "./storage/external-cache-store-interface.js";
export * from "./storage/external-cache-store-inmemory.js";
export * from "./storage/session-recall-store-interface.js";
export * from "./storage/session-recall-store-inmemory.js";

// Persistent Memory (pure modules)
export * from "./memory/tag-utils.js";
export * from "./memory/memory-stream-filter.js";
export * from "./memory/memory-extractor.js";
export * from "./memory/memory-retriever.js";
export type { MemoryFsMirrorAdapter } from "./memory/fs-mirror.js";
export * from "./memory/memory-manager.js";

// Knowledge Base (pure runtime-agnostic service & parsers)
export * from "./knowledge/markdown-chunker.js";
export * from "./knowledge/code-skeleton.js";
export * from "./knowledge/query-utils.js";
export * from "./knowledge/query-expander.js";
export * from "./knowledge/keyword-expand-client.js";
export * from "./knowledge/knowledge-router.js";
export * from "./knowledge/knowledge-groups.js";
export * from "./knowledge/knowledge-service.js";
export * from "./knowledge/external-cache-utils.js";
export * from "./knowledge/external-cache-extractor.js";
export * from "./knowledge/external-cache-service.js";

// Providers & Load Balancing
export * from "./provider/provider.js";
export * from "./provider/provider-manager.js";
export * from "./provider/utils.js";
export * from "./provider/openai-compatible.js";
export * from "./provider/openai-responses.js";
export * from "./provider/anthropic.js";
export * from "./provider/gemini.js";
export * from "./provider/load-balanced-provider.js";
export * from "./provider/multimodal.js";

// Tools (zero-dependency adapters & registry)
export * from "./tools/mcp-adapter.js";
export * from "./tools/mcp-http-client.js";
export * from "./tools/tool-registry.js";

// Cache & Context
export * from "./cache/response-cache.js";
export * from "./context/token-estimator.js";
export * from "./context/image-trimmer.js";
export * from "./context/context-manager.js";
export * from "./compact/compact-strategy.js";

// Session & Streaming DX (pure runtime-agnostic)
export * from "./session/session.js";
export * from "./session/session-helpers.js";
export * from "./session/session-stream.js";
export * from "./session/session-recall-utils.js";
export * from "./session/session-recall-service.js";
