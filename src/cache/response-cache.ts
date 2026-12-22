import { createHash } from "node:crypto";
import type { IProvider } from "../provider/provider.js";
import type {
  ProviderChatRequest,
  ProviderChatResponse,
  ProviderChunkResponse,
} from "../types/provider.js";
import type { AIClientHooks, CacheStats } from "../types/telemetry.js";
import { safeInvokeHook } from "../types/telemetry.js";
import { resolveReasoningSetting } from "../provider/utils.js";

export interface ResponseCacheOptions {
  /**
   * Time to live in milliseconds for cached responses. Defaults to 5 minutes (300,000ms).
   * Set to 0 to disable TTL expiration.
   */
  ttlMs?: number;

  /**
   * Maximum number of entries stored in the LRU cache. Defaults to 1000.
   */
  maxEntries?: number;

  /**
   * Custom key generator function.
   */
  keyGenerator?: (request: ProviderChatRequest, protocol: string) => string;
}

interface CacheEntry {
  response: ProviderChatResponse;
  expiresAt: number;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

/**
 * High-performance in-memory LRU Response Cache with TTL expiration.
 */
export class ResponseCache {
  private readonly map = new Map<string, CacheEntry>();
  private readonly defaultTtlMs: number;
  private readonly maxEntries: number;
  private readonly customKeyGen?: (request: ProviderChatRequest, protocol: string) => string;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(options: ResponseCacheOptions = {}) {
    this.defaultTtlMs = options.ttlMs ?? 5 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 1000;
    this.customKeyGen = options.keyGenerator;
  }

  /**
   * Generates a deterministic hash key for a chat request.
   */
  generateKey(request: ProviderChatRequest, protocol: string = ""): string {
    if (this.customKeyGen) {
      return this.customKeyGen(request, protocol);
    }

    let customOpts: Record<string, unknown> | undefined;
    if (request.customOptions) {
      const cleaned: Record<string, unknown> = { ...request.customOptions };
      delete cleaned.noCache;
      delete cleaned.maxRetries;
      delete cleaned.retryDelayMs;
      delete cleaned.timeoutMs;
      if (Object.keys(cleaned).length > 0) {
        customOpts = cleaned;
      }
    }

    const payload = {
      protocol,
      model: request.model ?? "",
      system: request.system ?? "",
      temperature: request.temperature,
      maxTokens: request.maxTokens,
      reasoning: resolveReasoningSetting(request.reasoning),
      customOptions: customOpts,
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
    };

    return createHash("sha256").update(stableStringify(payload)).digest("hex");
  }

  /**
   * Retrieve a cached response if valid and not expired.
   */
  get(key: string): ProviderChatResponse | undefined {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }

    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) {
      this.map.delete(key);
      this.misses++;
      return undefined;
    }

    this.hits++;
    // Refresh LRU order (delete & re-insert)
    this.map.delete(key);
    this.map.set(key, entry);

    return {
      role: "assistant",
      content: entry.response.content,
      reasoning: entry.response.reasoning,
      usage: entry.response.usage ? { ...entry.response.usage } : undefined,
      target: entry.response.target ? { ...entry.response.target } : undefined,
      raw: {
        ...(typeof entry.response.raw === "object" && entry.response.raw !== null
          ? (entry.response.raw as Record<string, unknown>)
          : {}),
        cached: true,
      },
    };
  }

  /**
   * Store a chat response in the cache.
   */
  set(key: string, response: ProviderChatResponse, ttlMs?: number): void {
    if (this.maxEntries <= 0) {
      return;
    }
    const ttl = ttlMs !== undefined ? ttlMs : this.defaultTtlMs;
    const expiresAt = ttl > 0 ? Date.now() + ttl : 0;

    // Refresh existing key order or evict LRU when full
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
        this.evictions++;
      }
    }

    this.map.set(key, {
      response: {
        role: "assistant",
        content: response.content,
        reasoning: response.reasoning,
        usage: response.usage ? { ...response.usage } : undefined,
        target: response.target ? { ...response.target } : undefined,
        raw: response.raw,
      },
      expiresAt,
    });
  }

  /**
   * Check if a key is present and not expired.
   */
  has(key: string): boolean {
    const entry = this.map.get(key);
    if (!entry) return false;
    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) {
      this.map.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Delete an entry by key.
   */
  delete(key: string): boolean {
    return this.map.delete(key);
  }

  /**
   * Clear all cache entries and reset hit/miss counters.
   */
  clear(): void {
    this.map.clear();
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
  }

  /**
   * Return cache utilization statistics (hits, misses, evictions, hitRate).
   */
  getStats(): CacheStats {
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      size: this.map.size,
      maxEntries: this.maxEntries,
      hitRate: total > 0 ? this.hits / total : 0,
    };
  }

  /**
   * Total number of cached entries.
   */
  get size(): number {
    return this.map.size;
  }
}

/**
 * CachedProvider wraps any IProvider with response-level caching.
 */
export class CachedProvider implements IProvider {
  public readonly protocol: string;
  private readonly provider: IProvider;
  private readonly cache: ResponseCache;
  private readonly hooks?: AIClientHooks;

  constructor(
    provider: IProvider,
    options?: ResponseCacheOptions | ResponseCache,
    hooks?: AIClientHooks
  ) {
    this.protocol = provider.protocol;
    this.provider = provider;
    this.hooks = hooks;
    if (options instanceof ResponseCache) {
      this.cache = options;
    } else {
      this.cache = new ResponseCache(options);
    }

    // Transparently proxy custom methods/properties of underlying provider (e.g. LoadBalancedProvider)
    return new Proxy(this, {
      get(target: any, prop: string | symbol, receiver: any) {
        if (prop in target) {
          return Reflect.get(target, prop, receiver);
        }
        const underlyingProp = (target.provider as any)?.[prop];
        if (typeof underlyingProp === "function") {
          return underlyingProp.bind(target.provider);
        }
        return underlyingProp;
      },
    });
  }

  getCache(): ResponseCache {
    return this.cache;
  }

  getUnderlyingProvider(): IProvider {
    return this.provider;
  }

  async chat(request: ProviderChatRequest): Promise<ProviderChatResponse> {
    const noCache = Boolean(request.customOptions?.noCache);
    let key: string | undefined;

    if (!noCache) {
      key = this.cache.generateKey(request, this.protocol);
      const cached = this.cache.get(key);
      if (cached) {
        safeInvokeHook(this.hooks?.onCacheHit, {
          protocol: this.protocol,
          model: request.model,
          key,
          streaming: false,
        });
        return cached;
      }
    }

    const response = await this.provider.chat(request);

    if (!noCache && key) {
      this.cache.set(key, response);
    }

    return response;
  }

  async chatStream(request: ProviderChatRequest): Promise<AsyncIterable<ProviderChunkResponse>> {
    const noCache = Boolean(request.customOptions?.noCache);
    let key: string | undefined;

    if (!noCache) {
      key = this.cache.generateKey(request, this.protocol);
      const cached = this.cache.get(key);
      if (cached) {
        safeInvokeHook(this.hooks?.onCacheHit, {
          protocol: this.protocol,
          model: request.model,
          key,
          streaming: true,
        });
        return (async function* () {
          // Playback cached reasoning and content in chunks
          if (cached.reasoning) {
            yield {
              delta: "",
              reasoning: cached.reasoning,
              role: "assistant",
              done: false,
              target: cached.target,
              raw: { cached: true },
            };
          }
          const text = cached.content;
          const chunkSize = 20;
          for (let i = 0; i < text.length; i += chunkSize) {
            yield {
              delta: text.slice(i, i + chunkSize),
              role: "assistant",
              done: false,
              target: cached.target,
              raw: { cached: true },
            };
          }
          yield {
            delta: "",
            role: "assistant",
            done: true,
            usage: cached.usage,
            target: cached.target,
            raw: { cached: true },
          };
        })();
      }
    }

    const underlyingStream = await this.provider.chatStream(request);
    const cache = this.cache;

    return (async function* () {
      let accumulatedContent = "";
      let accumulatedReasoning = "";
      let finalUsage = undefined;
      let finalTarget = undefined;
      let finalRaw = undefined;

      for await (const chunk of underlyingStream) {
        accumulatedContent += chunk.delta || "";
        if (chunk.reasoning) {
          accumulatedReasoning += chunk.reasoning;
        }
        if (chunk.usage) {
          finalUsage = chunk.usage;
        }
        if (chunk.target) {
          finalTarget = chunk.target;
        }
        if (chunk.raw) {
          finalRaw = chunk.raw;
        }
        yield chunk;
      }

      if (!noCache && key && (accumulatedContent.length > 0 || accumulatedReasoning.length > 0)) {
        cache.set(key, {
          role: "assistant",
          content: accumulatedContent,
          reasoning: accumulatedReasoning.length > 0 ? accumulatedReasoning : undefined,
          usage: finalUsage,
          target: finalTarget,
          raw: finalRaw,
        });
      }
    })();
  }
}
