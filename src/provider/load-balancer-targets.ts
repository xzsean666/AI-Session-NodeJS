import type {
  EndpointTarget,
  LoadBalanceOptions,
  ProviderProtocol,
  ReasoningSetting,
} from "../types/provider.js";
import { InvalidRequestError } from "../types/errors.js";
import type { AIClientHooks, Logger } from "../types/telemetry.js";

export interface TargetMetrics {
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
  reasoning?: ReasoningSetting;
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
