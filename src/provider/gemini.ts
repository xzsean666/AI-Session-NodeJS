import type { IProvider } from "./provider.js";
import type {
  ProviderConfig,
  ProviderChatRequest,
  ProviderChatResponse,
  ProviderChunkResponse,
  Usage,
} from "../types/provider.js";
import type { ToolCall } from "../types/message.js";
import { ProviderError, RateLimitError, InvalidRequestError } from "../types/errors.js";
import {
  handleProviderHttpError,
  iterateSSEEvents,
  extractProviderRequestOptions,
  executeProviderFetch,
  resolveReasoningSetting,
  reasoningEffortToBudgetTokens,
  appendEndpointUrl,
  mergeHeaders,
  sanitizeUnmatchedToolMessages,
} from "./utils.js";
import { parseDataUrl } from "./multimodal.js";
import { ProviderManager } from "./provider-manager.js";

function resolveLocalRef(
  ref: string,
  root: Record<string, unknown>
): unknown {
  if (!ref.startsWith("#/")) return undefined;
  const segments = ref
    .slice(2)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: unknown = root;
  for (const seg of segments) {
    if (!cur || typeof cur !== "object" || !(seg in (cur as Record<string, unknown>))) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function sanitizeGeminiSchema(
  schema: unknown,
  root?: Record<string, unknown>,
  activeRefs: Set<string> = new Set()
): unknown {
  if (Array.isArray(schema)) {
    return schema.map((item) => sanitizeGeminiSchema(item, root, activeRefs));
  }
  if (!schema || typeof schema !== "object") {
    return schema;
  }
  const src = schema as Record<string, unknown>;
  const effectiveRoot = root ?? src;

  if (typeof src.$ref === "string") {
    const ref = src.$ref;
    if (!activeRefs.has(ref)) {
      const target = resolveLocalRef(ref, effectiveRoot);
      if (target !== undefined) {
        const nextRefs = new Set(activeRefs);
        nextRefs.add(ref);
        return sanitizeGeminiSchema(target, effectiveRoot, nextRefs);
      }
    }
    return {};
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (
      k === "$schema" ||
      k === "additionalProperties" ||
      k === "$id" ||
      k === "$defs" ||
      k === "definitions" ||
      k === "$ref"
    ) {
      continue;
    }
    out[k] = sanitizeGeminiSchema(v, effectiveRoot, activeRefs);
  }
  return out;
}

function parseGeminiUsage(usageMetadata: unknown): Usage | undefined {
  if (!usageMetadata || typeof usageMetadata !== "object") return undefined;
  const u = usageMetadata as {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
    totalTokenCount?: number;
  };
  const candidatesTokens = u.candidatesTokenCount;
  const thoughtsTokens = u.thoughtsTokenCount;
  const cachedTokens = u.cachedContentTokenCount;
  const completionTokens =
    candidatesTokens !== undefined || thoughtsTokens !== undefined
      ? (candidatesTokens ?? 0) + (thoughtsTokens ?? 0)
      : undefined;
  const usage: Usage = {
    promptTokens: u.promptTokenCount,
    completionTokens,
    totalTokens: u.totalTokenCount,
  };
  if (typeof cachedTokens === "number") {
    usage.cachedTokens = cachedTokens;
  }
  if (typeof thoughtsTokens === "number") {
    usage.reasoningTokens = thoughtsTokens;
  }
  return usage;
}

function throwGeminiPayloadError(errorPayload: unknown, protocol: string): never {
  let message = `Provider "${protocol}" returned an error payload`;
  let statusCode: number | undefined;
  let statusText = "";

  if (typeof errorPayload === "string") {
    message = errorPayload;
  } else if (errorPayload && typeof errorPayload === "object") {
    const errObj = errorPayload as Record<string, unknown>;
    if (typeof errObj.message === "string") {
      message = errObj.message;
    }
    if (typeof errObj.code === "number") {
      statusCode = errObj.code;
    }
    if (typeof errObj.status === "string") {
      statusText = errObj.status;
    }
  }

  const options = {
    protocol,
    statusCode,
    rawError: errorPayload,
  };

  if (statusCode === 429 || statusText === "RESOURCE_EXHAUSTED") {
    throw new RateLimitError(message, options);
  }
  throw new ProviderError(message, options);
}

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

  getCacheIdentity(): Record<string, unknown> {
    return {
      model: this.config.model,
      baseUrl: this.baseUrl,
      reasoning: this.config.reasoning,
      customOptions: this.config.customOptions ? { ...this.config.customOptions } : undefined,
    };
  }

  private getEndpoint(model: string, streaming: boolean): string {
    const modelId = model.replace(/^models\//, "");
    const encodedModel = encodeURIComponent(modelId);
    const action = streaming ? ":streamGenerateContent" : ":generateContent";
    const ensureQuery = streaming ? { alt: "sse" } : undefined;

    let pathname = "";
    try {
      pathname = new URL(this.baseUrl).pathname.replace(/\/+$/, "");
    } catch {
      pathname = this.baseUrl.replace(/[?#].*$/, "").replace(/\/+$/, "");
    }

    if (pathname.includes(":streamGenerateContent")) {
      return appendEndpointUrl(this.baseUrl, "", { alt: "sse" });
    }
    if (pathname.includes(":generateContent")) {
      return appendEndpointUrl(this.baseUrl, "");
    }
    if (pathname.includes("/models/")) {
      return appendEndpointUrl(this.baseUrl, action, ensureQuery);
    }
    if (pathname.endsWith("/v1beta") || pathname.endsWith("/v1")) {
      return appendEndpointUrl(this.baseUrl, `/models/${encodedModel}${action}`, ensureQuery);
    }
    return appendEndpointUrl(this.baseUrl, `/v1beta/models/${encodedModel}${action}`, ensureQuery);
  }

  private getHeaders(): Record<string, string> {
    return mergeHeaders(
      { "Content-Type": "application/json" },
      this.config.headers,
      this.config.apiKey ? { "x-goog-api-key": this.config.apiKey } : undefined
    );
  }

  private buildContents(request: ProviderChatRequest): {
    systemInstruction?: { parts: Array<{ text: string }> };
    contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }>;
  } {
    let systemText = request.system;
    const contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];

    for (const msg of sanitizeUnmatchedToolMessages(request.messages)) {
      if (msg.role === "system") {
        const txt = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
        if (!systemText) {
          systemText = txt;
        } else {
          systemText = `${systemText}\n\n${txt}`;
        }
      } else if (msg.role === "tool") {
        const rawText = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
        let parsedResp: Record<string, unknown> = { result: rawText };
        try {
          const maybeObj = JSON.parse(rawText);
          if (maybeObj && typeof maybeObj === "object" && !Array.isArray(maybeObj)) {
            parsedResp = maybeObj as Record<string, unknown>;
          }
        } catch {
          // keep wrapped string result
        }
        contents.push({
          role: "user",
          parts: [
            {
              functionResponse: {
                name: msg.name || "tool",
                response: parsedResp,
              },
            } as any,
          ],
        });
      } else if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
        const parts: Array<any> = [];
        if (typeof msg.content === "string" && msg.content.length > 0) {
          parts.push({ text: msg.content });
        }
        for (const tc of msg.toolCalls) {
          parts.push({
            functionCall: {
              name: tc.name,
              args: tc.arguments ?? {},
            },
          });
        }
        contents.push({
          role: "model",
          parts,
        });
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
                const parsed = parseDataUrl(url);
                if (parsed) {
                  parts.push({
                    inlineData: {
                      mimeType: parsed.mimeType,
                      data: parsed.data,
                    },
                  });
                } else if (/^https?:\/\//i.test(url)) {
                  this.config.logger?.warn?.(
                    "Gemini inlineData does not support remote HTTP(S) image_url directly; skipping image part",
                    { url }
                  );
                }
              } else if (
                item.type === "document" &&
                (item as { source?: unknown }).source &&
                typeof (item as { source?: unknown }).source === "object"
              ) {
                const src = (item as { source: { url?: string; data?: string; mimeType?: string } })
                  .source;
                if (src.data) {
                  parts.push({
                    inlineData: {
                      mimeType: src.mimeType || "application/pdf",
                      data: src.data,
                    },
                  });
                } else if (src.url && /^https?:\/\//i.test(src.url)) {
                  parts.push({
                    fileData: {
                      fileUri: src.url,
                      mimeType: src.mimeType || "application/pdf",
                    },
                  });
                }
              } else if (
                item.type === "audio" &&
                (item as { source?: unknown }).source &&
                typeof (item as { source?: unknown }).source === "object"
              ) {
                const src = (item as { source: { data?: string; format?: string; mimeType?: string } })
                  .source;
                if (src.data) {
                  const parsed = parseDataUrl(src.data);
                  parts.push({
                    inlineData: {
                      mimeType:
                        parsed?.mimeType ||
                        src.mimeType ||
                        (src.format === "mp3" ? "audio/mpeg" : "audio/wav"),
                      data: parsed ? parsed.data : src.data,
                    },
                  });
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

    const { customOptions, retries, retryDelayMs, timeoutMs } = extractProviderRequestOptions(
      this.config,
      request
    );

    const rawGenConfig = customOptions.generationConfig;
    const generationConfig: Record<string, unknown> =
      rawGenConfig && typeof rawGenConfig === "object" && !Array.isArray(rawGenConfig)
        ? { ...(rawGenConfig as Record<string, unknown>) }
        : {};
    if (request.temperature !== undefined) {
      generationConfig.temperature = request.temperature;
    }
    if (request.maxTokens !== undefined) {
      generationConfig.maxOutputTokens = request.maxTokens;
    }
    if (request.responseFormat && generationConfig.responseMimeType === undefined) {
      generationConfig.responseMimeType = "application/json";
      if (
        request.responseFormat.type === "json_schema" &&
        request.responseFormat.schema &&
        generationConfig.responseSchema === undefined
      ) {
        generationConfig.responseSchema = sanitizeGeminiSchema(request.responseFormat.schema);
      }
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

    if (request.tools && request.tools.length > 0 && payload.tools === undefined) {
      payload.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters ?? { type: "object", properties: {} },
          })),
        },
      ];
      if (request.toolChoice && payload.toolConfig === undefined) {
        if (request.toolChoice === "auto") {
          payload.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
        } else if (request.toolChoice === "none") {
          payload.toolConfig = { functionCallingConfig: { mode: "NONE" } };
        } else if (request.toolChoice === "required") {
          payload.toolConfig = { functionCallingConfig: { mode: "ANY" } };
        } else if (typeof request.toolChoice === "object") {
          payload.toolConfig = {
            functionCallingConfig: {
              mode: "ANY",
              allowedFunctionNames: [request.toolChoice.name],
            },
          };
        }
      }
    }

    const response = await executeProviderFetch(
      fetchFn,
      this.protocol,
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: request.signal,
      },
      retries,
      retryDelayMs,
      timeoutMs,
      { hooks: this.config.hooks, logger: this.config.logger }
    );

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
    const toolCalls: ToolCall[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part?.functionCall && typeof part.functionCall.name === "string") {
        toolCalls.push({
          id: part.functionCall.id || `gem_call_${i}`,
          name: part.functionCall.name,
          arguments:
            part.functionCall.args &&
            typeof part.functionCall.args === "object" &&
            !Array.isArray(part.functionCall.args)
              ? (part.functionCall.args as Record<string, unknown>)
              : {},
        });
        continue;
      }
      if (typeof part?.text !== "string") continue;
      if (part.thought) {
        thoughtPart += part.text;
      } else {
        textPart += part.text;
      }
    }
    if (!textPart && parts.length > 0 && !parts[0]?.thought && !parts[0]?.functionCall) {
      textPart = parts[0]?.text ?? "";
    }
    const reasoning =
      reasoningSetting?.enabled === false ? undefined : thoughtPart || undefined;

    const usage = parseGeminiUsage(data.usageMetadata);

    return {
      role: "assistant",
      content: textPart,
      reasoning,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      stopReason: firstCandidate?.finishReason ?? undefined,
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

    const { customOptions, retries, retryDelayMs, timeoutMs } = extractProviderRequestOptions(
      this.config,
      request
    );

    const rawGenConfig = customOptions.generationConfig;
    const generationConfig: Record<string, unknown> =
      rawGenConfig && typeof rawGenConfig === "object" && !Array.isArray(rawGenConfig)
        ? { ...(rawGenConfig as Record<string, unknown>) }
        : {};
    if (request.temperature !== undefined) {
      generationConfig.temperature = request.temperature;
    }
    if (request.maxTokens !== undefined) {
      generationConfig.maxOutputTokens = request.maxTokens;
    }
    if (request.responseFormat && generationConfig.responseMimeType === undefined) {
      generationConfig.responseMimeType = "application/json";
      if (
        request.responseFormat.type === "json_schema" &&
        request.responseFormat.schema &&
        generationConfig.responseSchema === undefined
      ) {
        generationConfig.responseSchema = sanitizeGeminiSchema(request.responseFormat.schema);
      }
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

    if (request.tools && request.tools.length > 0 && payload.tools === undefined) {
      payload.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters ?? { type: "object", properties: {} },
          })),
        },
      ];
      if (request.toolChoice && payload.toolConfig === undefined) {
        if (request.toolChoice === "auto") {
          payload.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
        } else if (request.toolChoice === "none") {
          payload.toolConfig = { functionCallingConfig: { mode: "NONE" } };
        } else if (request.toolChoice === "required") {
          payload.toolConfig = { functionCallingConfig: { mode: "ANY" } };
        } else if (typeof request.toolChoice === "object") {
          payload.toolConfig = {
            functionCallingConfig: {
              mode: "ANY",
              allowedFunctionNames: [request.toolChoice.name],
            },
          };
        }
      }
    }

    const response = await executeProviderFetch(
      fetchFn,
      this.protocol,
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: request.signal,
      },
      retries,
      retryDelayMs,
      timeoutMs,
      { hooks: this.config.hooks, logger: this.config.logger }
    );

    if (!response.ok) {
      await handleProviderHttpError(response, this.protocol);
    }

    if (!response.body) {
      throw new ProviderError("No response stream body returned by provider", {
        protocol: this.protocol,
      });
    }

    const protocol = this.protocol;

    return (async function* () {
      let lastUsage: Usage | undefined;
      let lastStopReason: string | undefined;
      const toolCalls: ToolCall[] = [];

      for await (const event of iterateSSEEvents(response.body!)) {
        const dataStr = event.data?.trim();
        if (!dataStr) continue;

        let parsed: any;
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          continue;
        }

        if (parsed?.error) {
          throwGeminiPayloadError(parsed.error, protocol);
        }

        const candidate = parsed.candidates?.[0];
        const parts: any[] = Array.isArray(candidate?.content?.parts)
          ? candidate.content.parts
          : [];
        let text = "";
        let thought = "";
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          if (part?.functionCall && typeof part.functionCall.name === "string") {
            toolCalls.push({
              id: part.functionCall.id || `gem_call_${toolCalls.length}`,
              name: part.functionCall.name,
              arguments:
                part.functionCall.args &&
                typeof part.functionCall.args === "object" &&
                !Array.isArray(part.functionCall.args)
                  ? (part.functionCall.args as Record<string, unknown>)
                  : {},
            });
            continue;
          }
          if (typeof part?.text !== "string") continue;
          if (part.thought) {
            thought += part.text;
          } else {
            text += part.text;
          }
        }
        const finishReason = candidate?.finishReason;
        const isDone = Boolean(finishReason && finishReason !== "null");
        if (isDone) {
          lastStopReason = String(finishReason);
        }

        const usage = parseGeminiUsage(parsed.usageMetadata);
        if (usage) {
          lastUsage = usage;
        }

        yield {
          delta: text,
          reasoning: reasoningDisabled ? undefined : (thought || undefined),
          toolCalls: isDone && toolCalls.length > 0 ? toolCalls : undefined,
          stopReason: isDone ? lastStopReason : undefined,
          role: "assistant",
          done: isDone,
          usage,
          raw: parsed,
        };

        if (isDone) {
          return;
        }
      }

      // Emit final done chunk if stream closed without explicit finishReason
      yield {
        delta: "",
        role: "assistant",
        done: true,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        stopReason: lastStopReason,
        usage: lastUsage,
      };
    })();
  }
}

// Auto-register default "gemini" protocol in ProviderManager
ProviderManager.registerProvider("gemini", (cfg) => new GeminiProvider(cfg));
