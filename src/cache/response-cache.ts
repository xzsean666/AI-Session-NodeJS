import type { IProvider } from "../provider/provider.js";
import type {
  ProviderChatRequest,
  ProviderChatResponse,
  ProviderChunkResponse,
} from "../types/provider.js";
import type { AIClientHooks, CacheStats } from "../types/telemetry.js";
import { safeInvokeHook } from "../types/telemetry.js";
import { resolveReasoningSetting } from "../provider/utils.js";
import { toChatMessage, type ToolCall } from "../types/message.js";

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();

/**
 * Pure runtime-agnostic SHA-256 hex digest (zero `node:crypto` dependency).
 * Keeps `ai-session/core` fully free of Node.js built-in imports.
 */
export function sha256Hex(input: string): string {
  const bytes = textEncoder.encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const ror = (v: number, n: number) => (v >>> n) | (v << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ror(w[i - 15], 7) ^ ror(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = ror(w[i - 2], 17) ^ ror(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ror(e, 6) ^ ror(e, 11) ^ ror(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ror(a, 2) ^ ror(a, 13) ^ ror(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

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
  keyGenerator?: (
    request: ProviderChatRequest,
    protocol: string,
    identity?: Record<string, unknown>
  ) => string;
}

interface CacheEntry {
  response: ProviderChatResponse;
  expiresAt: number;
}

export function stableStringify(value: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "bigint") {
    return JSON.stringify(value.toString());
  }
  if (typeof value !== "object") {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? "null" : serialized;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "null" : JSON.stringify(value.toISOString());
  }
  if (value instanceof RegExp) {
    return JSON.stringify(value.toString());
  }

  if (seen.has(value)) {
    return '"[Circular]"';
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return `[${value
        .map((item) =>
          item === undefined || typeof item === "function" || typeof item === "symbol"
            ? "null"
            : stableStringify(item, seen)
        )
        .join(",")}]`;
    }

    if (value instanceof Map) {
      const entries = Array.from(value.entries())
        .map(([k, v]) => [stableStringify(k, seen), stableStringify(v, seen)] as const)
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      return `{"$map":[${entries.map(([k, v]) => `[${k},${v}]`).join(",")}]}`;
    }

    if (value instanceof Set) {
      const items = Array.from(value.values())
        .map((item) =>
          item === undefined || typeof item === "function" || typeof item === "symbol"
            ? "null"
            : stableStringify(item, seen)
        )
        .sort();
      return `{"$set":[${items.join(",")}]}`;
    }

    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => {
        const v = obj[k];
        return v !== undefined && typeof v !== "function" && typeof v !== "symbol";
      })
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k], seen)}`).join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function cleanCustomOptions(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const cleaned: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  delete cleaned.noCache;
  delete cleaned.maxRetries;
  delete cleaned.retryDelayMs;
  delete cleaned.timeoutMs;
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function cleanCacheIdentity(identity?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!identity) return undefined;
  const cleaned: Record<string, unknown> = { ...identity };
  delete cleaned.noCache;
  if ("customOptions" in cleaned) {
    const cleanedCustom = cleanCustomOptions(cleaned.customOptions);
    if (cleanedCustom) {
      cleaned.customOptions = cleanedCustom;
    } else {
      delete cleaned.customOptions;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/**
 * High-performance in-memory LRU Response Cache with TTL expiration.
 */
export class ResponseCache {
  private readonly map = new Map<string, CacheEntry>();
  private readonly defaultTtlMs: number;
  private readonly maxEntries: number;
  private readonly customKeyGen?: (
    request: ProviderChatRequest,
    protocol: string,
    identity?: Record<string, unknown>
  ) => string;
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
  generateKey(
    request: ProviderChatRequest,
    protocol: string = "",
    identity?: Record<string, unknown>
  ): string {
    if (this.customKeyGen) {
      return this.customKeyGen(request, protocol, identity);
    }

    const customOpts = cleanCustomOptions(request.customOptions);
    const cleanedIdentity = cleanCacheIdentity(identity);

    const payload = {
      protocol,
      identity: cleanedIdentity,
      pinnedTarget: request.pinnedTarget,
      model: request.model ?? "",
      system: request.system ?? "",
      temperature: request.temperature,
      maxTokens: request.maxTokens,
      reasoning: resolveReasoningSetting(request.reasoning),
      cacheControl: request.cacheControl,
      responseFormat: request.responseFormat,
      tools: request.tools,
      toolChoice: request.toolChoice,
      customOptions: customOpts,
      messages: request.messages.map((m) => toChatMessage(m)),
    };

    return sha256Hex(stableStringify(payload));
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
      toolCalls: entry.response.toolCalls ? structuredClone(entry.response.toolCalls) : undefined,
      stopReason: entry.response.stopReason,
      cached: true,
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
        toolCalls: response.toolCalls ? structuredClone(response.toolCalls) : undefined,
        stopReason: response.stopReason,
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
      get(target: CachedProvider, prop: string | symbol, receiver: unknown) {
        if (prop in target) {
          return Reflect.get(target, prop, receiver);
        }
        const underlyingProp = (target.provider as unknown as Record<string | symbol, unknown>)?.[prop];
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

  private resolveCacheContext(request: ProviderChatRequest): {
    noCache: boolean;
    key?: string;
  } {
    if (request.customOptions?.noCache) {
      return { noCache: true };
    }
    const identity = this.provider.getCacheIdentity?.();
    const providerCustomOpts = identity?.customOptions as Record<string, unknown> | undefined;
    const providerNoCache =
      identity?.noCache === true ||
      Boolean(providerCustomOpts && providerCustomOpts.noCache === true);
    if (providerNoCache) {
      return { noCache: true };
    }
    return {
      noCache: false,
      key: this.cache.generateKey(request, this.protocol, identity),
    };
  }

  async chat(request: ProviderChatRequest): Promise<ProviderChatResponse> {
    const { noCache, key } = this.resolveCacheContext(request);

    if (!noCache && key) {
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
    const { noCache, key } = this.resolveCacheContext(request);

    if (!noCache && key) {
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
              cached: true,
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
              cached: true,
              target: cached.target,
              raw: { cached: true },
            };
          }
          yield {
            delta: "",
            role: "assistant",
            done: true,
            toolCalls: cached.toolCalls ? structuredClone(cached.toolCalls) : undefined,
            stopReason: cached.stopReason,
            cached: true,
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
      let finalToolCalls: ToolCall[] | undefined;
      let finalStopReason: string | undefined;
      let finalUsage = undefined;
      let finalTarget = undefined;
      let finalRaw = undefined;

      for await (const chunk of underlyingStream) {
        accumulatedContent += chunk.delta || "";
        if (chunk.reasoning) {
          accumulatedReasoning += chunk.reasoning;
        }
        if (chunk.toolCalls && chunk.toolCalls.length > 0) {
          finalToolCalls = structuredClone(chunk.toolCalls);
        }
        if (chunk.stopReason !== undefined) {
          finalStopReason = chunk.stopReason;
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

      if (
        !noCache &&
        key &&
        (accumulatedContent.length > 0 ||
          accumulatedReasoning.length > 0 ||
          Boolean(finalToolCalls?.length))
      ) {
        cache.set(key, {
          role: "assistant",
          content: accumulatedContent,
          reasoning: accumulatedReasoning.length > 0 ? accumulatedReasoning : undefined,
          toolCalls: finalToolCalls,
          stopReason: finalStopReason,
          usage: finalUsage,
          target: finalTarget,
          raw: finalRaw,
        });
      }
    })();
  }
}
