import type { IProvider } from "./provider.js";
import type {
  ProviderConfig,
  ProviderChatRequest,
  ProviderChatResponse,
  ProviderChunkResponse,
  Usage,
} from "../types/provider.js";
import { ProviderError, InvalidRequestError } from "../types/errors.js";
import {
  handleProviderHttpError,
  iterateSSEEvents,
  fetchWithRetry,
  resolveReasoningSetting,
  reasoningEffortToBudgetTokens,
} from "./utils.js";
import { ProviderManager } from "./provider-manager.js";

/**
 * Provider adapter for Google Gemini API and compatible proxies.
 */
export class GeminiProvider implements IProvider {
  public readonly protocol: string;
  private readonly config: ProviderConfig;
  private readonly baseUrl: string;

  constructor(config: ProviderConfig) {
    if (!config || !config.baseUrl) {
      throw new InvalidRequestError("GeminiProvider requires baseUrl in config");
    }
    this.protocol = config.protocol || "gemini";
    this.config = config;
    this.baseUrl = config.baseUrl;
  }

  private getBaseUrl(): string {
    return this.baseUrl.replace(/\/+$/, "");
  }

  private getEndpoint(model: string, streaming: boolean): string {
    const base = this.getBaseUrl();
    const action = streaming ? ":streamGenerateContent?alt=sse" : ":generateContent";

    if (base.includes(":generateContent") || base.includes(":streamGenerateContent")) {
      return base;
    }

    if (base.includes("/models/")) {
      return `${base}${action}`;
    }

    if (base.endsWith("/v1beta") || base.endsWith("/v1")) {
      return `${base}/models/${model}${action}`;
    }

    return `${base}/v1beta/models/${model}${action}`;
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.config.headers,
    };
    if (this.config.apiKey) {
      headers["x-goog-api-key"] = this.config.apiKey;
    }
    return headers;
  }

  private buildContents(request: ProviderChatRequest): {
    systemInstruction?: { parts: Array<{ text: string }> };
    contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }>;
  } {
    let systemText = request.system;
    const contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];

    for (const msg of request.messages) {
      if (msg.role === "system") {
        const txt = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
        if (!systemText) {
          systemText = txt;
        } else {
          systemText = `${systemText}\n\n${txt}`;
        }
      } else {
        const geminiRole = msg.role === "assistant" ? "model" : "user";
        const parts: Array<any> = [];
        if (typeof msg.content === "string") {
          parts.push({ text: msg.content });
        } else if (Array.isArray(msg.content)) {
          for (const item of msg.content) {
            if (typeof item === "string") {
              parts.push({ text: item });
            } else if (item && typeof item === "object") {
              if (item.type === "text" && typeof item.text === "string") {
                parts.push({ text: item.text });
              } else if (item.type === "image_url" && (item as any).image_url?.url) {
                const url = (item as any).image_url.url;
                if (url.startsWith("data:")) {
                  const match = url.match(/^data:([^;]+);base64,(.+)$/);
                  if (match) {
                    parts.push({
                      inlineData: {
                        mimeType: match[1],
                        data: match[2],
                      },
                    });
                  }
                }
              } else if ("inlineData" in item) {
                parts.push(item);
              }
            }
          }
        } else {
          parts.push({ text: String(msg.content ?? "") });
        }
        if (parts.length === 0) {
          parts.push({ text: "" });
        }
        contents.push({
          role: geminiRole,
          parts,
        });
      }
    }

    // Merge consecutive turns with the same role (Gemini requires strict user/model alternation)
    const mergedContents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];
    for (const c of contents) {
      if (mergedContents.length > 0 && mergedContents[mergedContents.length - 1].role === c.role) {
        mergedContents[mergedContents.length - 1].parts.push(...c.parts);
      } else {
        mergedContents.push({ role: c.role, parts: [...c.parts] });
      }
    }

    // Gemini requires the first turn to be 'user'
    if (mergedContents.length > 0 && mergedContents[0].role === "model") {
      mergedContents.unshift({ role: "user", parts: [{ text: "Hello" }] });
    }

    let systemInstruction: { parts: Array<{ text: string }> } | undefined;
    if (systemText) {
      systemInstruction = {
        parts: [{ text: systemText }],
      };
    }

    return { systemInstruction, contents: mergedContents };
  }

  async chat(request: ProviderChatRequest): Promise<ProviderChatResponse> {
    const fetchFn = this.config.fetch ?? globalThis.fetch;
    const model = request.model ?? this.config.model;

    if (!model) {
      throw new InvalidRequestError("Model must be specified in request or provider config");
    }

    const endpoint = this.getEndpoint(model, false);
    const headers = this.getHeaders();
    const { systemInstruction, contents } = this.buildContents(request);

    const generationConfig: Record<string, unknown> = {};
    if (request.temperature !== undefined) {
      generationConfig.temperature = request.temperature;
    }
    if (request.maxTokens !== undefined) {
      generationConfig.maxOutputTokens = request.maxTokens;
    }

    const reasoningSetting = resolveReasoningSetting(request.reasoning ?? this.config.reasoning);
    if (reasoningSetting && generationConfig.thinkingConfig === undefined) {
      if (!reasoningSetting.enabled) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      } else if (reasoningSetting.budgetTokens !== undefined || reasoningSetting.effort) {
        generationConfig.thinkingConfig = {
          thinkingBudget:
            reasoningSetting.budgetTokens ?? reasoningEffortToBudgetTokens(reasoningSetting.effort),
        };
      }
    }

    const customOptions = { ...this.config.customOptions, ...request.customOptions };
    delete (customOptions as Record<string, unknown>).noCache;
    const retries =
      typeof customOptions.maxRetries === "number" ? (customOptions.maxRetries as number) : 2;
    const retryDelayMs =
      typeof customOptions.retryDelayMs === "number" ? (customOptions.retryDelayMs as number) : 1500;
    delete (customOptions as Record<string, unknown>).maxRetries;
    delete (customOptions as Record<string, unknown>).retryDelayMs;

    const payload: Record<string, unknown> = {
      contents,
      ...customOptions,
    };

    if (systemInstruction) {
      payload.systemInstruction = systemInstruction;
    }
    if (Object.keys(generationConfig).length > 0) {
      payload.generationConfig = generationConfig;
    }

    let response: Response;
    try {
      response = await fetchWithRetry(
        fetchFn,
        endpoint,
        {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: request.signal,
        },
        retries,
        retryDelayMs
      );
    } catch (err: unknown) {
      if (err instanceof Error && err.name === "AbortError") {
        throw err;
      }
      throw new ProviderError(`Network error communicating with ${this.protocol} provider`, {
        protocol: this.protocol,
        cause: err,
      });
    }

    if (!response.ok) {
      await handleProviderHttpError(response, this.protocol);
    }

    let data: any;
    try {
      data = await response.json();
    } catch (err: unknown) {
      throw new ProviderError("Invalid JSON response from Gemini provider", {
        protocol: this.protocol,
        statusCode: response.status,
        cause: err,
      });
    }

    const firstCandidate = data.candidates?.[0];
    const parts: any[] = Array.isArray(firstCandidate?.content?.parts)
      ? firstCandidate.content.parts
      : [];
    let textPart = "";
    let thoughtPart = "";
    for (const part of parts) {
      if (typeof part?.text !== "string") continue;
      if (part.thought) {
        thoughtPart += part.text;
      } else {
        textPart += part.text;
      }
    }
    if (!textPart && parts.length > 0 && !parts[0]?.thought) {
      textPart = parts[0]?.text ?? "";
    }
    const reasoning =
      reasoningSetting?.enabled === false ? undefined : thoughtPart || undefined;

    let usage: Usage | undefined;
    if (data.usageMetadata) {
      usage = {
        promptTokens: data.usageMetadata.promptTokenCount,
        completionTokens: data.usageMetadata.candidatesTokenCount,
        totalTokens: data.usageMetadata.totalTokenCount,
      };
    }

    return {
      role: "assistant",
      content: textPart,
      reasoning,
      usage,
      raw: data,
    };
  }

  async chatStream(request: ProviderChatRequest): Promise<AsyncIterable<ProviderChunkResponse>> {
    const fetchFn = this.config.fetch ?? globalThis.fetch;
    const model = request.model ?? this.config.model;

    if (!model) {
      throw new InvalidRequestError("Model must be specified in request or provider config");
    }

    const endpoint = this.getEndpoint(model, true);
    const headers = this.getHeaders();
    const { systemInstruction, contents } = this.buildContents(request);

    const generationConfig: Record<string, unknown> = {};
    if (request.temperature !== undefined) {
      generationConfig.temperature = request.temperature;
    }
    if (request.maxTokens !== undefined) {
      generationConfig.maxOutputTokens = request.maxTokens;
    }

    const reasoningSetting = resolveReasoningSetting(request.reasoning ?? this.config.reasoning);
    const reasoningDisabled = reasoningSetting?.enabled === false;
    if (reasoningSetting && generationConfig.thinkingConfig === undefined) {
      if (!reasoningSetting.enabled) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      } else if (reasoningSetting.budgetTokens !== undefined || reasoningSetting.effort) {
        generationConfig.thinkingConfig = {
          thinkingBudget:
            reasoningSetting.budgetTokens ?? reasoningEffortToBudgetTokens(reasoningSetting.effort),
        };
      }
    }

    const customOptions = { ...this.config.customOptions, ...request.customOptions };
    delete (customOptions as Record<string, unknown>).noCache;
    const retries =
      typeof customOptions.maxRetries === "number" ? (customOptions.maxRetries as number) : 2;
    const retryDelayMs =
      typeof customOptions.retryDelayMs === "number" ? (customOptions.retryDelayMs as number) : 1500;
    delete (customOptions as Record<string, unknown>).maxRetries;
    delete (customOptions as Record<string, unknown>).retryDelayMs;

    const payload: Record<string, unknown> = {
      contents,
      ...customOptions,
    };

    if (systemInstruction) {
      payload.systemInstruction = systemInstruction;
    }
    if (Object.keys(generationConfig).length > 0) {
      payload.generationConfig = generationConfig;
    }

    let response: Response;
    try {
      response = await fetchWithRetry(
        fetchFn,
        endpoint,
        {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: request.signal,
        },
        retries,
        retryDelayMs
      );
    } catch (err: unknown) {
      if (err instanceof Error && err.name === "AbortError") {
        throw err;
      }
      throw new ProviderError(`Network error communicating with ${this.protocol} provider`, {
        protocol: this.protocol,
        cause: err,
      });
    }

    if (!response.ok) {
      await handleProviderHttpError(response, this.protocol);
    }

    if (!response.body) {
      throw new ProviderError("No response stream body returned by provider", {
        protocol: this.protocol,
      });
    }

    return (async function* () {
      for await (const event of iterateSSEEvents(response.body!)) {
        const dataStr = event.data?.trim();
        if (!dataStr) continue;

        let parsed: any;
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          continue;
        }

        const candidate = parsed.candidates?.[0];
        const parts: any[] = Array.isArray(candidate?.content?.parts)
          ? candidate.content.parts
          : [];
        let text = "";
        let thought = "";
        for (const part of parts) {
          if (typeof part?.text !== "string") continue;
          if (part.thought) {
            thought += part.text;
          } else {
            text += part.text;
          }
        }
        const finishReason = candidate?.finishReason;
        const isDone = Boolean(finishReason && finishReason !== "null");

        const usage = parsed.usageMetadata
          ? {
              promptTokens: parsed.usageMetadata.promptTokenCount,
              completionTokens: parsed.usageMetadata.candidatesTokenCount,
              totalTokens: parsed.usageMetadata.totalTokenCount,
            }
          : undefined;

        yield {
          delta: text,
          reasoning: reasoningDisabled ? undefined : (thought || undefined),
          role: "assistant",
          done: isDone,
          usage,
          raw: parsed,
        };

        if (isDone) {
          return;
        }
      }
    })();
  }
}

// Auto-register default "gemini" protocol in ProviderManager
ProviderManager.registerProvider("gemini", (cfg) => new GeminiProvider(cfg));
