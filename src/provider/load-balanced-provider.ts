import type { IProvider } from "./provider.js";
import type {
  EndpointTarget,
  LoadBalanceOptions,
  LoadBalanceStrategy,
  ProviderChatRequest,
  ProviderChatResponse,
  ProviderChunkResponse,
  ProviderConfig,
  ProviderProtocol,
  TargetInfo,
} from "../types/provider.js";
import { AuthenticationError, InvalidRequestError, ProviderError, RateLimitError } from "../types/errors.js";
import type { AIClientHooks, LoadBalancerHealth, Logger, TargetHealth } from "../types/telemetry.js";
import { safeInvokeHook } from "../types/telemetry.js";
import { ProviderManager } from "./provider-manager.js";

interface TargetMetrics {
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  totalLatencyMs: number;
  lastError?: string;
  lastSuccessAt?: number;
  lastFailureAt?: number;
}

export interface LoadBalancedProviderOptions extends LoadBalanceOptions {
  protocol: ProviderProtocol;
  model: string;
  targets?: EndpointTarget[];
  baseUrl?: string;
  baseUrls?: string[];
  apiKey?: string;
  apiKeys?: string[];
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  reasoning?: import("../types/provider.js").ReasoningSetting;
  logger?: Logger;
  hooks?: AIClientHooks;
  customOptions?: Record<string, unknown>;
}

/**
 * Normalizes various options into a clean list of EndpointTarget objects.
 */
export function normalizeEndpointTargets(options: {
  targets?: EndpointTarget[];
  baseUrl?: string;
  baseUrls?: string[];
  apiKey?: string;
  apiKeys?: string[];
  headers?: Record<string, string>;
  customOptions?: Record<string, unknown>;
}): EndpointTarget[] {
  const explicitTargets = options.targets;
  if (explicitTargets && explicitTargets.length > 0) {
    return explicitTargets.map((t) => ({
      protocol: t.protocol,
      baseUrl: t.baseUrl,
      apiKey: t.apiKey !== undefined ? t.apiKey : options.apiKey,
      model: t.model,
      weight: t.weight ?? 1,
      headers: { ...options.headers, ...t.headers },
      customOptions: { ...options.customOptions, ...t.customOptions },
    }));
  }

  const baseUrls: string[] = [];
  if (options.baseUrls && options.baseUrls.length > 0) {
    baseUrls.push(...options.baseUrls);
  } else if (options.baseUrl) {
    baseUrls.push(options.baseUrl);
  }

  const apiKeys: Array<string | undefined> = [];
  if (options.apiKeys && options.apiKeys.length > 0) {
    apiKeys.push(...options.apiKeys);
  } else if (options.apiKey !== undefined) {
    apiKeys.push(options.apiKey);
  } else {
    apiKeys.push(undefined);
  }

  if (baseUrls.length === 0) {
    throw new InvalidRequestError("LoadBalancedProvider requires at least one baseUrl or target");
  }

  const result: EndpointTarget[] = [];

  if (baseUrls.length === 1 && apiKeys.length > 1) {
    // 1 URL + multiple API Keys
    for (const key of apiKeys) {
      result.push({
        baseUrl: baseUrls[0],
        apiKey: key,
        weight: 1,
        headers: options.headers,
        customOptions: options.customOptions,
      });
    }
  } else if (baseUrls.length > 1 && apiKeys.length === 1) {
    // Multiple URLs + 1 shared API Key
    for (const url of baseUrls) {
      result.push({
        baseUrl: url,
        apiKey: apiKeys[0],
        weight: 1,
        headers: options.headers,
        customOptions: options.customOptions,
      });
    }
  } else if (baseUrls.length === apiKeys.length) {
    // Pair 1-to-1
    for (let i = 0; i < baseUrls.length; i++) {
      result.push({
        baseUrl: baseUrls[i],
        apiKey: apiKeys[i],
        weight: 1,
        headers: options.headers,
        customOptions: options.customOptions,
      });
    }
  } else {
    // Cross product or fallback
    for (const url of baseUrls) {
      for (const key of apiKeys) {
        result.push({
          baseUrl: url,
          apiKey: key,
          weight: 1,
          headers: options.headers,
          customOptions: options.customOptions,
        });
      }
    }
  }

  return result;
}

/**
 * LoadBalancedProvider distributes chat completions across multiple API Keys or Endpoint URLs
 * with support for Priority (Active/Passive Relay), Round-Robin, Random, Weighted routing,
 * 429 rate limit cooldown, and automatic failover.
 */
export class LoadBalancedProvider implements IProvider {
  public readonly protocol: string;
  private readonly model: string;
  private readonly rawOptions: LoadBalancedProviderOptions;
  private targets: EndpointTarget[];
  private providers: IProvider[];
  private strategy: LoadBalanceStrategy;
  private readonly cooldownMs: number;
  private readonly configuredMaxRetries?: number;
  private readonly sessionAffinity: boolean;
  private readonly repinOnFailover: boolean;
  private readonly failoverOnAuthError: boolean;
  private readonly maxPinnedSessions: number;
  private readonly cooldowns: Map<number, number> = new Map();
  private readonly pinnedSessions: Map<string, number> = new Map();
  private metrics: Map<number, TargetMetrics> = new Map();
  private readonly logger?: Logger;
  private readonly hooks?: AIClientHooks;
  private currentIndex = 0;
  private targetGeneration = 0;

  constructor(options: LoadBalancedProviderOptions) {
    if (!options || !options.protocol) {
      throw new InvalidRequestError("LoadBalancedProvider requires a valid protocol");
    }
    if (!options.model) {
      throw new InvalidRequestError("LoadBalancedProvider requires a model");
    }

    this.rawOptions = options;
    this.protocol = options.protocol;
    this.model = options.model;
    this.targets = normalizeEndpointTargets(options);
    this.strategy = options.strategy ?? "round-robin";
    this.cooldownMs = options.cooldownMs ?? 30000;
    this.configuredMaxRetries = options.maxRetries;
    this.sessionAffinity = Boolean(options.sessionAffinity);
    this.repinOnFailover = options.repinOnFailover !== false;
    this.failoverOnAuthError = options.failoverOnAuthError !== false;
    this.maxPinnedSessions = options.maxPinnedSessions ?? 10000;
    this.logger = options.logger;
    this.hooks = options.hooks;
    this.providers = [];
    this.rebuildProviders();
  }

  getCacheIdentity(): Record<string, unknown> {
    return {
      strategy: this.strategy,
      targets: this.targets.map((t) => ({
        protocol: t.protocol ?? this.protocol,
        baseUrl: t.baseUrl,
        model: t.model ?? this.model,
        reasoning: this.rawOptions.reasoning,
        customOptions: t.customOptions ? { ...t.customOptions } : undefined,
      })),
    };
  }

  private pinKey(sessionId: string, userId?: string): string {
    return userId ? `${userId}\0${sessionId}` : sessionId;
  }

  private getEffectiveMaxAttempts(): number {
    return Math.min(this.configuredMaxRetries ?? Math.max(this.targets.length, 1), this.targets.length);
  }

  private isTargetCurrent(generation: number, targetIndex: number, target: EndpointTarget): boolean {
    return this.targetGeneration === generation && this.targets[targetIndex] === target;
  }

  private sameTargetIdentity(a: EndpointTarget, b: EndpointTarget): boolean {
    return (
      a.baseUrl === b.baseUrl &&
      a.apiKey === b.apiKey &&
      (a.protocol ?? this.protocol) === (b.protocol ?? this.protocol) &&
      (a.model ?? this.model) === (b.model ?? this.model)
    );
  }

  private getOrCreateMetrics(index: number): TargetMetrics {
    let m = this.metrics.get(index);
    if (!m) {
      m = {
        successCount: 0,
        failureCount: 0,
        consecutiveFailures: 0,
        totalLatencyMs: 0,
      };
      this.metrics.set(index, m);
    }
    return m;
  }

  private recordTargetSuccess(index: number, latencyMs: number): void {
    const m = this.getOrCreateMetrics(index);
    m.successCount++;
    m.consecutiveFailures = 0;
    m.totalLatencyMs += Math.max(0, latencyMs);
    m.lastSuccessAt = Date.now();
  }

  private recordTargetFailure(index: number, err: unknown): void {
    const m = this.getOrCreateMetrics(index);
    m.failureCount++;
    m.consecutiveFailures++;
    m.lastFailureAt = Date.now();
    m.lastError = err instanceof Error ? err.message : String(err);
  }

  /**
   * Returns a live health and latency snapshot across all load-balanced targets.
   */
  getHealth(): LoadBalancerHealth {
    const now = Date.now();
    let healthyTargets = 0;
    let coolingDownTargets = 0;

    const targets: TargetHealth[] = this.targets.map((t, index) => {
      const cooldownUntil = this.cooldowns.get(index);
      const isCooling = Boolean(cooldownUntil && now < cooldownUntil);
      if (isCooling) {
        coolingDownTargets++;
      } else {
        healthyTargets++;
        if (cooldownUntil) this.cooldowns.delete(index);
      }

      const m = this.metrics.get(index);
      const successCount = m?.successCount ?? 0;
      return {
        index,
        baseUrl: t.baseUrl,
        protocol: t.protocol ?? this.protocol,
        model: t.model ?? this.model,
        status: isCooling ? "cooling_down" : "healthy",
        cooldownRemainingMs: isCooling && cooldownUntil ? Math.max(0, cooldownUntil - now) : 0,
        successCount,
        failureCount: m?.failureCount ?? 0,
        consecutiveFailures: m?.consecutiveFailures ?? 0,
        avgLatencyMs: successCount > 0 && m ? m.totalLatencyMs / successCount : 0,
        lastError: m?.lastError,
        lastSuccessAt: m?.lastSuccessAt,
        lastFailureAt: m?.lastFailureAt,
      };
    });

    return {
      strategy: this.strategy,
      totalTargets: this.targets.length,
      healthyTargets,
      coolingDownTargets,
      pinnedSessions: this.pinnedSessions.size,
      targets,
    };
  }

  /**
   * Rebuild internal IProvider instances for each target.
   */
  private rebuildProviders(): void {
    const fetchFn = this.rawOptions.fetch;
    this.providers = this.targets.map((target) => {
      const config: ProviderConfig = {
        protocol: target.protocol ?? this.protocol,
        baseUrl: target.baseUrl,
        apiKey: target.apiKey,
        model: target.model ?? this.model,
        headers: target.headers,
        fetch: fetchFn,
        reasoning: this.rawOptions.reasoning,
        logger: this.logger,
        hooks: this.hooks,
        customOptions: {
          maxRetries: 0,
          ...target.customOptions,
        },
      };
      return ProviderManager.createProvider(config);
    });
  }

  /**
   * Safely set a pinned session with LRU eviction to prevent unbounded memory growth.
   */
  private setPinnedSession(sessionId: string, index: number): void {
    this.pinnedSessions.delete(sessionId);
    if (this.pinnedSessions.size >= this.maxPinnedSessions) {
      const oldest = this.pinnedSessions.keys().next().value;
      if (oldest !== undefined) {
        this.pinnedSessions.delete(oldest);
      }
    }
    this.pinnedSessions.set(sessionId, index);
  }

  /**
   * Match target index from targetIndex number, baseUrl string, or EndpointTarget object.
   */
  findTargetIndex(target: number | string | EndpointTarget): number {
    if (typeof target === "number") {
      if (target >= 0 && target < this.targets.length) {
        return target;
      }
      return -1;
    }

    if (typeof target === "string") {
      const exact = this.targets.findIndex((t) => t.baseUrl === target);
      if (exact >= 0) return exact;
      return this.targets.findIndex((t) => t.baseUrl.includes(target));
    }

    if (target && typeof target === "object" && target.baseUrl) {
      return this.targets.findIndex((t) => {
        if (t.baseUrl !== target.baseUrl) return false;
        if (target.apiKey !== undefined && t.apiKey !== target.apiKey) return false;
        return true;
      });
    }

    return -1;
  }

  /**
   * Explicitly pin a session to a specific target endpoint.
   */
  pinSession(sessionId: string, target: number | string | EndpointTarget, userId?: string): void {
    if (!sessionId) {
      throw new InvalidRequestError("pinSession requires a non-empty sessionId");
    }
    const index = this.findTargetIndex(target);
    if (index < 0) {
      throw new InvalidRequestError(
        `Cannot pin session: target "${typeof target === "object" ? target.baseUrl : target}" not found`
      );
    }
    this.setPinnedSession(this.pinKey(sessionId, userId), index);
  }

  /**
   * Unpin a session, reverting it to standard load balancing.
   */
  unpinSession(sessionId: string, userId?: string): boolean {
    return this.pinnedSessions.delete(this.pinKey(sessionId, userId));
  }

  /**
   * Get pinned target index for a sessionId, if established.
   * Accessing the index refreshes its recency in the LRU eviction queue.
   */
  getPinnedTargetIndex(sessionId: string, userId?: string): number | undefined {
    const key = this.pinKey(sessionId, userId);
    const idx = this.pinnedSessions.get(key);
    if (idx !== undefined) {
      this.pinnedSessions.delete(key);
      this.pinnedSessions.set(key, idx);
    }
    return idx;
  }

  /**
   * Get pinned EndpointTarget object for a sessionId.
   */
  getPinnedTarget(sessionId: string, userId?: string): EndpointTarget | undefined {
    const idx = this.getPinnedTargetIndex(sessionId, userId);
    if (idx !== undefined && idx >= 0 && idx < this.targets.length) {
      return this.targets[idx];
    }
    return undefined;
  }

  /**
   * Clear all pinned session mappings.
   */
  clearPinnedSessions(): void {
    this.pinnedSessions.clear();
  }

  /**
   * Get total number of currently pinned sessions.
   */
  getPinnedSessionsCount(): number {
    return this.pinnedSessions.size;
  }

  /**
   * Get all pinned sessions and their associated targets.
   */
  getAllPinnedSessions(): Map<string, EndpointTarget> {
    const map = new Map<string, EndpointTarget>();
    for (const [sessId, idx] of this.pinnedSessions.entries()) {
      if (idx >= 0 && idx < this.targets.length) {
        map.set(sessId, this.targets[idx]);
      }
    }
    return map;
  }

  /**
   * Dynamically update endpoint targets at runtime without breaking active sessions or context.
   */
  updateTargets(targets: EndpointTarget[]): void {
    if (!targets || targets.length === 0) {
      throw new InvalidRequestError("Must provide at least one target in updateTargets");
    }
    const previousTargets = this.targets;
    const previousPins = new Map<string, EndpointTarget>();
    for (const [sessKey, idx] of this.pinnedSessions.entries()) {
      if (idx >= 0 && idx < previousTargets.length) {
        previousPins.set(sessKey, previousTargets[idx]);
      }
    }
    const previousMetrics = new Map<EndpointTarget, TargetMetrics>();
    for (const [idx, m] of this.metrics.entries()) {
      if (idx >= 0 && idx < previousTargets.length) {
        previousMetrics.set(previousTargets[idx], m);
      }
    }

    this.targetGeneration++;
    this.targets = normalizeEndpointTargets({
      ...this.rawOptions,
      targets,
    });
    this.rebuildProviders();
    this.cooldowns.clear();
    this.currentIndex = 0;

    // Remap existing pinned sessions by matching endpoint identity (including model)
    this.pinnedSessions.clear();
    for (const [sessKey, prevTarget] of previousPins.entries()) {
      const remappedIdx = this.targets.findIndex((t) => this.sameTargetIdentity(t, prevTarget));
      if (remappedIdx >= 0) {
        this.pinnedSessions.set(sessKey, remappedIdx);
      }
    }

    // Remap metrics by matching endpoint identity and drop removed targets
    const remappedMetrics = new Map<number, TargetMetrics>();
    for (const [prevTarget, metric] of previousMetrics.entries()) {
      const remappedIdx = this.targets.findIndex((t) => this.sameTargetIdentity(t, prevTarget));
      if (remappedIdx >= 0) {
        remappedMetrics.set(remappedIdx, metric);
      }
    }
    this.metrics = remappedMetrics;
  }

  /**
   * Dynamically append a new endpoint target at runtime.
   */
  addTarget(target: EndpointTarget): void {
    if (!target || !target.baseUrl) {
      throw new InvalidRequestError("Target must have a valid baseUrl");
    }
    this.targets.push({
      protocol: target.protocol,
      baseUrl: target.baseUrl,
      apiKey: target.apiKey !== undefined ? target.apiKey : this.rawOptions.apiKey,
      model: target.model,
      weight: target.weight ?? 1,
      headers: { ...this.rawOptions.headers, ...target.headers },
      customOptions: { ...this.rawOptions.customOptions, ...target.customOptions },
    });
    this.rebuildProviders();
  }

  /**
   * Dynamically switch the load balancing / failover strategy at runtime.
   */
  setStrategy(strategy: LoadBalanceStrategy): void {
    this.strategy = strategy;
  }

  /**
   * Get all registered endpoint targets.
   */
  getTargets(): readonly EndpointTarget[] {
    return this.targets;
  }

  /**
   * Mark an endpoint target index as cooling down until now + durationMs.
   */
  markCooldown(index: number, durationMs: number = this.cooldownMs): void {
    if (index >= 0 && index < this.targets.length) {
      this.cooldowns.set(index, Date.now() + durationMs);
    }
  }

  /**
   * Check if a target index is currently in cooldown.
   */
  isCoolingDown(index: number): boolean {
    const cooldownUntil = this.cooldowns.get(index);
    if (!cooldownUntil) return false;
    if (Date.now() >= cooldownUntil) {
      this.cooldowns.delete(index);
      return false;
    }
    return true;
  }

  /**
   * Get available (non-cooling) target indices.
   */
  private getAvailableIndices(): number[] {
    const now = Date.now();
    const available: number[] = [];
    for (let i = 0; i < this.targets.length; i++) {
      const cooldownUntil = this.cooldowns.get(i);
      if (!cooldownUntil || now >= cooldownUntil) {
        if (cooldownUntil) this.cooldowns.delete(i);
        available.push(i);
      }
    }
    return available;
  }

  /**
   * Choose target index from candidate list based on current strategy.
   */
  private chooseIndexByStrategy(available: number[]): number {
    // Priority (Active/Passive Fallback): Always select first healthy target (Target 0 > Target 1 > ...)
    if (this.strategy === "priority") {
      return available[0];
    }

    if (this.strategy === "random") {
      const randomIdx = Math.floor(Math.random() * available.length);
      return available[randomIdx];
    }

    if (this.strategy === "weighted") {
      let totalWeight = 0;
      for (const idx of available) {
        totalWeight += Math.max(this.targets[idx].weight ?? 1, 1);
      }
      let rand = Math.random() * totalWeight;
      for (const idx of available) {
        const weight = Math.max(this.targets[idx].weight ?? 1, 1);
        if (rand < weight) {
          return idx;
        }
        rand -= weight;
      }
      return available[0];
    }

    // Default: Round-Robin
    const chosen = available.find((i) => i >= this.currentIndex) ?? available[0];
    this.currentIndex = (chosen + 1) % this.targets.length;
    return chosen;
  }

  /**
   * Select candidate index according to load balancing strategy and session pinning.
   */
  selectTargetIndex(
    excludeIndices: Set<number> = new Set(),
    sessionId?: string,
    requestedTarget?: number | string | EndpointTarget,
    isPinExplicitlyDisabled = false,
    userId?: string
  ): number {
    // 1. Explicit requested target (per-request override)
    if (requestedTarget !== undefined) {
      const reqIdx = this.findTargetIndex(requestedTarget);
      if (reqIdx >= 0 && !excludeIndices.has(reqIdx) && !this.isCoolingDown(reqIdx)) {
        return reqIdx;
      }
    }

    // 2. Existing pinned session lookup (unless pinning is explicitly disabled for this request)
    if (!isPinExplicitlyDisabled && sessionId) {
      const pinnedIdx = this.getPinnedTargetIndex(sessionId, userId);
      if (pinnedIdx !== undefined && pinnedIdx >= 0 && pinnedIdx < this.targets.length) {
        if (!excludeIndices.has(pinnedIdx) && !this.isCoolingDown(pinnedIdx)) {
          return pinnedIdx;
        }
      }
    }

    // 3. Retrieve available candidates
    let available = this.getAvailableIndices().filter((i) => !excludeIndices.has(i));

    if (available.length === 0) {
      // If all available are excluded, fallback to all non-excluded
      const nonExcluded: number[] = [];
      for (let i = 0; i < this.targets.length; i++) {
        if (!excludeIndices.has(i)) nonExcluded.push(i);
      }
      if (nonExcluded.length > 0) {
        available = nonExcluded;
      } else {
        return 0;
      }
    }

    return this.chooseIndexByStrategy(available);
  }

  /**
   * Shared failover classifier for both `chat()` and `chatStream()` to prevent drift.
   * Returns `true` when the error is retryable on another target (and records cooldown/hooks).
   */
  private handleAttemptError(
    err: unknown,
    target: EndpointTarget,
    targetIndex: number,
    triedIndices: Set<number>,
    generation: number,
    sessionId?: string
  ): boolean {
    if (err instanceof Error && err.name === "AbortError") {
      return false;
    }

    const isCurrent = this.isTargetCurrent(generation, targetIndex, target);

    if (err instanceof RateLimitError) {
      if (isCurrent) {
        this.recordTargetFailure(targetIndex, err);
        this.markCooldown(targetIndex, this.cooldownMs);
      }
      safeInvokeHook(this.hooks?.onFailover, {
        protocol: target.protocol ?? this.protocol,
        sessionId,
        fromIndex: targetIndex,
        fromBaseUrl: target.baseUrl,
        statusCode: err.statusCode,
        reason: "rate_limit",
        error: err,
      });
      this.logger?.warn?.("Failover after rate limit", {
        targetIndex,
        baseUrl: target.baseUrl,
        sessionId,
      });
      return true;
    }

    if (err instanceof AuthenticationError && this.failoverOnAuthError) {
      if (isCurrent) {
        this.recordTargetFailure(targetIndex, err);
      }
      const alternateExists = this.targets.some(
        (t, idx) => idx !== targetIndex && !triedIndices.has(idx) && t.apiKey !== target.apiKey
      );
      if (alternateExists) {
        if (isCurrent) {
          // Exclude all targets sharing the same failed API key from remaining failover attempts
          for (let idx = 0; idx < this.targets.length; idx++) {
            if (this.targets[idx].apiKey === target.apiKey) {
              triedIndices.add(idx);
            }
          }
          this.markCooldown(targetIndex, this.cooldownMs);
        }
        safeInvokeHook(this.hooks?.onFailover, {
          protocol: target.protocol ?? this.protocol,
          sessionId,
          fromIndex: targetIndex,
          fromBaseUrl: target.baseUrl,
          statusCode: err.statusCode,
          reason: "auth_error",
          error: err,
        });
        return true;
      }
      return false;
    }

    if (err instanceof ProviderError && (err.statusCode === undefined || err.statusCode >= 500)) {
      if (isCurrent) {
        this.recordTargetFailure(targetIndex, err);
        this.markCooldown(targetIndex, this.cooldownMs);
      }
      safeInvokeHook(this.hooks?.onFailover, {
        protocol: target.protocol ?? this.protocol,
        sessionId,
        fromIndex: targetIndex,
        fromBaseUrl: target.baseUrl,
        statusCode: err.statusCode,
        reason: err.statusCode === undefined ? "network_error" : "server_error",
        error: err,
      });
      return true;
    }

    if (isCurrent) {
      this.recordTargetFailure(targetIndex, err);
    }
    return false;
  }

  async chat(request: ProviderChatRequest): Promise<ProviderChatResponse> {
    const sessionId = request.sessionId;
    const userId = request.userId;
    const compositePinKey = sessionId ? this.pinKey(sessionId, userId) : undefined;
    const requestedTarget = request.pinnedTarget;
    const isPinExplicitlyDisabled = request.pinSession === false;
    const shouldAutoPin = request.pinSession === true || (request.pinSession !== false && this.sessionAffinity);
    const hasExistingPin = Boolean(compositePinKey && this.pinnedSessions.has(compositePinKey));
    const allowPinning = !isPinExplicitlyDisabled && (hasExistingPin || shouldAutoPin);

    const triedIndices = new Set<number>();
    const maxAttempts = this.getEffectiveMaxAttempts();
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (triedIndices.size >= this.targets.length) {
        break;
      }
      const generation = this.targetGeneration;
      const targetIndex = this.selectTargetIndex(
        triedIndices,
        sessionId,
        requestedTarget,
        isPinExplicitlyDisabled,
        userId
      );
      triedIndices.add(targetIndex);
      const provider = this.providers[targetIndex];
      const target = this.targets[targetIndex];

      const startedAt = Date.now();
      try {
        const res = await provider.chat(request);
        if (this.isTargetCurrent(generation, targetIndex, target)) {
          this.recordTargetSuccess(targetIndex, Date.now() - startedAt);

          // Update pinned target only on successful response
          if (compositePinKey && allowPinning) {
            if (this.repinOnFailover || !this.pinnedSessions.has(compositePinKey)) {
              this.setPinnedSession(compositePinKey, targetIndex);
            }
          }
        }

        const targetInfo: TargetInfo = {
          index: targetIndex,
          baseUrl: target.baseUrl,
          protocol: target.protocol ?? this.protocol,
          model: target.model ?? this.model,
        };
        res.target = targetInfo;
        if (res.raw && typeof res.raw === "object" && !Array.isArray(res.raw)) {
          res.raw = { ...(res.raw as Record<string, unknown>), target: targetInfo, targetIndex };
        } else if (res.raw === undefined) {
          res.raw = { target: targetInfo, targetIndex };
        }

        return res;
      } catch (err: unknown) {
        lastError = err;
        if (this.handleAttemptError(err, target, targetIndex, triedIndices, generation, sessionId)) {
          continue;
        }
        throw err;
      }
    }

    throw lastError ?? new ProviderError("All load balanced providers failed");
  }

  async chatStream(request: ProviderChatRequest): Promise<AsyncIterable<ProviderChunkResponse>> {
    const sessionId = request.sessionId;
    const userId = request.userId;
    const compositePinKey = sessionId ? this.pinKey(sessionId, userId) : undefined;
    const requestedTarget = request.pinnedTarget;
    const isPinExplicitlyDisabled = request.pinSession === false;
    const shouldAutoPin = request.pinSession === true || (request.pinSession !== false && this.sessionAffinity);
    const hasExistingPin = Boolean(compositePinKey && this.pinnedSessions.has(compositePinKey));
    const allowPinning = !isPinExplicitlyDisabled && (hasExistingPin || shouldAutoPin);

    const triedIndices = new Set<number>();
    const maxAttempts = this.getEffectiveMaxAttempts();
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (triedIndices.size >= this.targets.length) {
        break;
      }
      const generation = this.targetGeneration;
      const targetIndex = this.selectTargetIndex(
        triedIndices,
        sessionId,
        requestedTarget,
        isPinExplicitlyDisabled,
        userId
      );
      triedIndices.add(targetIndex);
      const provider = this.providers[targetIndex];
      const target = this.targets[targetIndex];

      const startedAt = Date.now();
      try {
        const stream = await provider.chatStream(request);

        const targetInfo: TargetInfo = {
          index: targetIndex,
          baseUrl: target.baseUrl,
          protocol: target.protocol ?? this.protocol,
          model: target.model ?? this.model,
        };

        const onStreamFailure = (err: unknown): void => {
          if (this.isTargetCurrent(generation, targetIndex, target)) {
            this.recordTargetFailure(targetIndex, err);
          }
        };
        const onStreamComplete = (): void => {
          if (this.isTargetCurrent(generation, targetIndex, target)) {
            this.recordTargetSuccess(targetIndex, Date.now() - startedAt);
            if (compositePinKey && allowPinning) {
              if (this.repinOnFailover || !this.pinnedSessions.has(compositePinKey)) {
                this.setPinnedSession(compositePinKey, targetIndex);
              }
            }
          }
        };
        return (async function* () {
          let completedNormally = false;
          try {
            for await (const chunk of stream) {
              if (chunk.raw && typeof chunk.raw === "object" && !Array.isArray(chunk.raw)) {
                yield {
                  ...chunk,
                  target: targetInfo,
                  raw: { ...(chunk.raw as Record<string, unknown>), target: targetInfo, targetIndex },
                };
              } else {
                yield {
                  ...chunk,
                  target: targetInfo,
                };
              }
            }
            completedNormally = true;
          } catch (err: unknown) {
            onStreamFailure(err);
            throw err;
          } finally {
            if (completedNormally) {
              onStreamComplete();
            }
          }
        })();
      } catch (err: unknown) {
        lastError = err;
        if (this.handleAttemptError(err, target, targetIndex, triedIndices, generation, sessionId)) {
          continue;
        }
        throw err;
      }
    }

    throw lastError ?? new ProviderError("All load balanced stream providers failed");
  }
}
