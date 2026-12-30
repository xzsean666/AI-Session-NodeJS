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
  appendEndpointUrl,
  mergeHeaders,
  sanitizeUnmatchedToolMessages,
} from "./utils.js";
import { ProviderManager } from "./provider-manager.js";
import { parseDataUrl } from "./multimodal.js";
import {
  buildResponsesPayload,
  iterateResponsesStream,
  parseResponsesResponse,
} from "./openai-responses.js";
import {
  createProviderOutputFilter,
  stripProviderOutputMarkers,
} from "./provider-output-filter.js";

function parseToolCallArguments(rawArgs: string): {
  args: Record<string, unknown>;
  parseError?: string;
} {
  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown> };
    }
    return {
      args: {},
      parseError: "Tool call arguments must be a JSON object",
    };
  } catch (err) {
    return {
      args: {},
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

function parseOpenAIUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const usage: Usage = {
    promptTokens: typeof r.prompt_tokens === "number" ? r.prompt_tokens : undefined,
    completionTokens: typeof r.completion_tokens === "number" ? r.completion_tokens : undefined,
    totalTokens: typeof r.total_tokens === "number" ? r.total_tokens : undefined,
  };
  const promptDetails = r.prompt_tokens_details as { cached_tokens?: unknown } | undefined;
  if (typeof promptDetails?.cached_tokens === "number") {
    usage.cachedTokens = promptDetails.cached_tokens;
  }
  const completionDetails = r.completion_tokens_details as { reasoning_tokens?: unknown } | undefined;
  if (typeof completionDetails?.reasoning_tokens === "number") {
    usage.reasoningTokens = completionDetails.reasoning_tokens;
  }
  return usage;
}

function applyResponseFormat(
  payload: Record<string, unknown>,
  request: ProviderChatRequest
): void {
  if (!request.responseFormat || payload.response_format !== undefined) {
    return;
  }
  if (request.responseFormat.type === "json_schema" && request.responseFormat.schema) {
    payload.response_format = {
      type: "json_schema",
      json_schema: {
        name: request.responseFormat.name ?? "response",
        strict: request.responseFormat.strict ?? false,
        schema: request.responseFormat.schema,
      },
    };
  } else {
    payload.response_format = { type: "json_object" };
  }
}

function throwOpenAIPayloadError(errorPayload: unknown, protocol: string): never {
  let message = `Provider "${protocol}" returned an error payload`;
  let statusCode: number | undefined;
  let errorCode = "";

  if (typeof errorPayload === "string") {
    message = errorPayload;
  } else if (errorPayload && typeof errorPayload === "object") {
    const errObj = errorPayload as Record<string, unknown>;
    if (typeof errObj.message === "string") {
      message = errObj.message;
    }
    if (typeof errObj.code === "number") {
      statusCode = errObj.code;
    } else if (typeof errObj.status === "number") {
      statusCode = errObj.status;
    }
    if (typeof errObj.type === "string") {
      errorCode = errObj.type;
    } else if (typeof errObj.code === "string") {
      errorCode = errObj.code;
    }
  }

  const options = {
    protocol,
    statusCode,
    rawError: errorPayload,
  };

  if (statusCode === 429 || /rate.?limit|quota/i.test(errorCode)) {
    throw new RateLimitError(message, options);
  }
  throw new ProviderError(message, options);
}

function isUnsupportedTemperaturePayload(bodyText: string): boolean {
  if (!bodyText) return false;
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { code?: unknown; param?: unknown; message?: unknown };
      code?: unknown;
      param?: unknown;
      message?: unknown;
    };
    const err = parsed?.error ?? parsed;
    const param = typeof err?.param === "string" ? err.param.toLowerCase() : "";
    const code = typeof err?.code === "string" ? err.code.toLowerCase() : "";
    const message = typeof err?.message === "string" ? err.message.toLowerCase() : "";
    if (param === "temperature") {
      return (
        code === "unsupported_parameter" ||
        code === "unsupported_value" ||
        message.includes("not supported") ||
        message.includes("unsupported")
      );
    }
    return (
      (code === "unsupported_parameter" || code === "unsupported_value") &&
      message.includes("temperature")
    );
  } catch {
    return false;
  }
}

async function isUnsupportedTemperatureResponse(response: Response): Promise<boolean> {
  if (response.status !== 400) return false;
  try {
    const bodyText = await response.clone().text();
    return isUnsupportedTemperaturePayload(bodyText);
  } catch {
    return false;
  }
}

/**
 * Provider adapter for OpenAI and OpenAI-compatible services (vLLM, LiteLLM, Ollama, etc.)
 */
export class OpenAICompatibleProvider implements IProvider {
  public readonly protocol: string;
  private readonly config: ProviderConfig;
  private readonly baseUrl: string;
  private readonly unsupportedTemperatureKeys = new Set<string>();

  constructor(config: ProviderConfig) {
    if (!config || !config.baseUrl) {
      throw new InvalidRequestError("OpenAICompatibleProvider requires baseUrl in config");
    }
    this.protocol = config.protocol || "openai";
    this.config = config;
    this.baseUrl = config.baseUrl;
  }

  getCacheIdentity(): Record<string, unknown> {
    return {
      model: this.config.model,
      baseUrl: this.baseUrl,
      apiMode: this.config.apiMode ?? "chat-completions",
      reasoning: this.config.reasoning,
      customOptions: this.config.customOptions ? { ...this.config.customOptions } : undefined,
    };
  }

  private getTemperatureCacheKey(apiMode: string, model: string): string {
    return `${apiMode}:${model}`;
  }

  private async postWithTemperatureFallback(params: {
    fetchFn: typeof fetch;
    endpoint: string;
    headers: Record<string, string>;
    payload: Record<string, unknown>;
    apiMode: string;
    model: string;
    signal?: AbortSignal;
    retries: number;
    retryDelayMs: number;
    timeoutMs: number;
  }): Promise<Response> {
    const {
      fetchFn,
      endpoint,
      headers,
      payload,
      apiMode,
      model,
      signal,
      retries,
      retryDelayMs,
      timeoutMs,
    } = params;
    const cacheKey = this.getTemperatureCacheKey(apiMode, model);
    if (this.unsupportedTemperatureKeys.has(cacheKey) && payload.temperature !== undefined) {
      delete payload.temperature;
    }

    const send = () =>
      executeProviderFetch(
        fetchFn,
        this.protocol,
        endpoint,
        {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal,
        },
        retries,
        retryDelayMs,
        timeoutMs,
        { hooks: this.config.hooks, logger: this.config.logger }
      );

    const response = await send();
    if (
      payload.temperature !== undefined &&
      (await isUnsupportedTemperatureResponse(response))
    ) {
      this.unsupportedTemperatureKeys.add(cacheKey);
      this.config.logger?.warn?.(
        "Model rejected temperature parameter; retrying without temperature",
        { protocol: this.protocol, apiMode, model }
      );
      try {
        await response.body?.cancel();
      } catch {
        // ignore cancel failure
      }
      delete payload.temperature;
      return send();
    }
    return response;
  }

  private getResponsesEndpoint(): string {
    try {
      const parsed = new URL(this.baseUrl);
      const normalizedPath = parsed.pathname.replace(/\/+$/, "");
      if (normalizedPath.endsWith("/responses")) {
        parsed.pathname = normalizedPath;
        return parsed.toString();
      }
    } catch {
      const stripped = this.baseUrl.replace(/[?#].*$/, "").replace(/\/+$/, "");
      if (stripped.endsWith("/responses")) {
        return this.baseUrl;
      }
    }
    return appendEndpointUrl(this.baseUrl, "/responses");
  }

  private getChatEndpoint(): string {
    try {
      const parsed = new URL(this.baseUrl);
      const normalizedPath = parsed.pathname.replace(/\/+$/, "");
      if (normalizedPath.endsWith("/chat/completions")) {
        parsed.pathname = normalizedPath;
        return parsed.toString();
      }
    } catch {
      const stripped = this.baseUrl.replace(/[?#].*$/, "").replace(/\/+$/, "");
      if (stripped.endsWith("/chat/completions")) {
        return this.baseUrl;
      }
    }
    return appendEndpointUrl(this.baseUrl, "/chat/completions");
  }

  private getHeaders(): Record<string, string> {
    return mergeHeaders(
      { "Content-Type": "application/json" },
      this.config.headers,
      this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : undefined
    );
  }

  private buildMessages(request: ProviderChatRequest): Array<Record<string, any>> {
    const messages: Array<Record<string, any>> = [];

    // Prepend system prompt if provided and not already the first system message
    if (request.system) {
      const firstIsSameSystem =
        request.messages.length > 0 &&
        request.messages[0].role === "system" &&
        request.messages[0].content === request.system;

      if (!firstIsSameSystem) {
        messages.push({ role: "system", content: request.system });
      }
    }

    for (const msg of sanitizeUnmatchedToolMessages(request.messages)) {
      if (msg.role === "tool") {
        messages.push({
          role: "tool",
          tool_call_id: msg.toolCallId ?? "",
          content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
        });
      } else if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
        messages.push({
          role: "assistant",
          content: msg.content || null,
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments:
                typeof tc.rawArguments === "string"
                  ? tc.rawArguments
                  : JSON.stringify(tc.arguments ?? {}),
            },
          })),
        });
      } else {
        const content = Array.isArray(msg.content)
          ? msg.content.map((part) => {
              if (!part || typeof part !== "object") return part;
              const obj = part as Record<string, unknown>;
              if (obj.type === "document" && obj.source && typeof obj.source === "object") {
                const src = obj.source as {
                  url?: string;
                  data?: string;
                  mimeType?: string;
                  filename?: string;
                };
                const fileData =
                  src.data && src.mimeType
                    ? `data:${src.mimeType};base64,${src.data}`
                    : src.url;
                return {
                  type: "file",
                  file: {
                    ...(src.filename ? { filename: src.filename } : {}),
                    file_data: fileData,
                  },
                };
              }
              if (obj.type === "audio" && obj.source && typeof obj.source === "object") {
                const src = obj.source as { data?: string; format?: string; mimeType?: string };
                const parsed = src.data ? parseDataUrl(src.data) : null;
                const format =
                  src.format ?? (src.mimeType?.split("/")[1]?.replace("mpeg", "mp3") || "wav");
                return {
                  type: "input_audio",
                  input_audio: {
                    data: parsed ? parsed.data : src.data,
                    format,
                  },
                };
              }
              return part;
            })
          : msg.content;
        messages.push({ role: msg.role, content });
      }
    }

    return messages;
  }

  private applyToolsToPayload(
    payload: Record<string, unknown>,
    request: ProviderChatRequest
  ): void {
    if (request.tools && request.tools.length > 0 && payload.tools === undefined) {
      payload.tools = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters ?? { type: "object", properties: {} },
        },
      }));
    }
    if (request.toolChoice && payload.tool_choice === undefined) {
      if (typeof request.toolChoice === "string") {
        payload.tool_choice = request.toolChoice;
      } else {
        payload.tool_choice = {
          type: "function",
          function: { name: request.toolChoice.name },
        };
      }
    }
  }

  private parseToolCalls(rawToolCalls: unknown): ToolCall[] | undefined {
    if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) {
      return undefined;
    }
    return rawToolCalls.map((tc: unknown, idx: number) => {
      const obj = (tc && typeof tc === "object" ? tc : {}) as {
        id?: string;
        function?: { name?: string; arguments?: unknown };
      };
      const rawArgs =
        typeof obj.function?.arguments === "string"
          ? obj.function.arguments
          : JSON.stringify(obj.function?.arguments ?? {});
      const { args, parseError } = parseToolCallArguments(rawArgs === "" ? "{}" : rawArgs);
      const toolCall: ToolCall = {
        id: obj.id || `call_${idx}`,
        name: obj.function?.name || "",
        arguments: args,
        rawArguments: rawArgs,
      };
      if (parseError !== undefined) {
        toolCall.argumentsParseError = parseError;
      }
      return toolCall;
    });
  }

  async chat(request: ProviderChatRequest): Promise<ProviderChatResponse> {
    const fetchFn = this.config.fetch ?? globalThis.fetch;
    const endpoint = this.getChatEndpoint();
    const headers = this.getHeaders();
    const model = request.model ?? this.config.model;

    if (!model) {
      throw new InvalidRequestError("Model must be specified in request or provider config");
    }

    const { customOptions, retries, retryDelayMs, timeoutMs } = extractProviderRequestOptions(
      this.config,
      request
    );

    if (this.config.apiMode === "responses") {
      const respEndpoint = this.getResponsesEndpoint();
      const respPayload = buildResponsesPayload({
        model,
        request,
        defaultReasoning: this.config.reasoning,
        customOptions,
        stream: false,
      });
      const respHttp = await this.postWithTemperatureFallback({
        fetchFn,
        endpoint: respEndpoint,
        headers,
        payload: respPayload,
        apiMode: "responses",
        model,
        signal: request.signal,
        retries,
        retryDelayMs,
        timeoutMs,
      });
      if (!respHttp.ok) {
        await handleProviderHttpError(respHttp, this.protocol);
      }
      let respData: Record<string, unknown>;
      try {
        respData = (await respHttp.json()) as Record<string, unknown>;
      } catch (err: unknown) {
        throw new ProviderError("Invalid JSON response from OpenAI Responses API", {
          protocol: this.protocol,
          statusCode: respHttp.status,
          cause: err,
        });
      }
      if (respData?.error) {
        throwOpenAIPayloadError(respData.error, this.protocol);
      }
      return parseResponsesResponse(respData);
    }

    const reasoningSetting = resolveReasoningSetting(request.reasoning ?? this.config.reasoning);
    const payload: Record<string, unknown> = {
      model,
      messages: this.buildMessages(request),
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      stream: false,
      ...customOptions,
    };
    if (reasoningSetting && payload.reasoning_effort === undefined) {
      if (!reasoningSetting.enabled) {
        payload.reasoning_effort = "none";
      } else if (reasoningSetting.effort) {
        payload.reasoning_effort = reasoningSetting.effort;
      } else {
        payload.reasoning_effort = "medium";
      }
    }

    this.applyToolsToPayload(payload, request);
    applyResponseFormat(payload, request);

    const response = await this.postWithTemperatureFallback({
      fetchFn,
      endpoint,
      headers,
      payload,
      apiMode: "chat-completions",
      model,
      signal: request.signal,
      retries,
      retryDelayMs,
      timeoutMs,
    });

    if (!response.ok) {
      await handleProviderHttpError(response, this.protocol);
    }

    let data: any;
    try {
      data = await response.json();
    } catch (err: unknown) {
      throw new ProviderError("Invalid JSON response from OpenAI-compatible provider", {
        protocol: this.protocol,
        statusCode: response.status,
        cause: err,
      });
    }

    if (data?.error && (!Array.isArray(data.choices) || data.choices.length === 0)) {
      throwOpenAIPayloadError(data.error, this.protocol);
    }

    const choice = data.choices?.[0];
    const reasoningDisabled = reasoningSetting?.enabled === false;
    const rawReasoning =
      choice?.message?.reasoning_content ||
      choice?.message?.reasoning ||
      undefined;
    const reasoning = reasoningDisabled ? undefined : rawReasoning;
    const content = stripProviderOutputMarkers(choice?.message?.content ?? "");
    if (reasoning && typeof data === "object" && data !== null) {
      (data as any).reasoning = reasoning;
    }
    const usage = parseOpenAIUsage(data.usage);

    const toolCalls = this.parseToolCalls(choice?.message?.tool_calls);
    const stopReason = choice?.finish_reason ?? undefined;

    return {
      role: "assistant",
      content,
      reasoning,
      toolCalls,
      stopReason,
      usage,
      raw: data,
    };
  }

  async chatStream(request: ProviderChatRequest): Promise<AsyncIterable<ProviderChunkResponse>> {
    const fetchFn = this.config.fetch ?? globalThis.fetch;
    const endpoint = this.getChatEndpoint();
    const headers = this.getHeaders();
    const model = request.model ?? this.config.model;

    if (!model) {
      throw new InvalidRequestError("Model must be specified in request or provider config");
    }

    const { customOptions, retries, retryDelayMs, timeoutMs } = extractProviderRequestOptions(
      this.config,
      request
    );

    const reasoningSetting = resolveReasoningSetting(request.reasoning ?? this.config.reasoning);
    const reasoningDisabled = reasoningSetting?.enabled === false;

    if (this.config.apiMode === "responses") {
      const respEndpoint = this.getResponsesEndpoint();
      const respPayload = buildResponsesPayload({
        model,
        request,
        defaultReasoning: this.config.reasoning,
        customOptions,
        stream: true,
      });
      const respHttp = await this.postWithTemperatureFallback({
        fetchFn,
        endpoint: respEndpoint,
        headers,
        payload: respPayload,
        apiMode: "responses",
        model,
        signal: request.signal,
        retries,
        retryDelayMs,
        timeoutMs,
      });
      if (!respHttp.ok) {
        await handleProviderHttpError(respHttp, this.protocol);
      }
      if (!respHttp.body) {
        throw new ProviderError("No response stream body returned by Responses API", {
          protocol: this.protocol,
        });
      }
      const protocol = this.protocol;
      return iterateResponsesStream(respHttp.body, {
        reasoningDisabled,
        onPayloadError: (err) => throwOpenAIPayloadError(err, protocol),
      });
    }
    const includeUsage =
      customOptions.stream_options !== false && customOptions.stream_options !== null;
    if (customOptions.stream_options === false || customOptions.stream_options === null) {
      delete customOptions.stream_options;
    }

    const payload: Record<string, unknown> = {
      model,
      messages: this.buildMessages(request),
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      stream: true,
      ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
      ...customOptions,
    };
    if (reasoningSetting && payload.reasoning_effort === undefined) {
      if (!reasoningSetting.enabled) {
        payload.reasoning_effort = "none";
      } else if (reasoningSetting.effort) {
        payload.reasoning_effort = reasoningSetting.effort;
      } else {
        payload.reasoning_effort = "medium";
      }
    }

    this.applyToolsToPayload(payload, request);
    applyResponseFormat(payload, request);

    const response = await this.postWithTemperatureFallback({
      fetchFn,
      endpoint,
      headers,
      payload,
      apiMode: "chat-completions",
      model,
      signal: request.signal,
      retries,
      retryDelayMs,
      timeoutMs,
    });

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
      let accumulatedUsage: Usage | undefined = undefined;
      let lastStopReason: string | undefined;
      const outputFilter = createProviderOutputFilter();
      const toolCallBuffers = new Map<
        number,
        { id: string; name: string; rawArguments: string }
      >();

      const buildAssembledToolCalls = (): ToolCall[] | undefined => {
        if (toolCallBuffers.size === 0) return undefined;
        return Array.from(toolCallBuffers.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([idx, buf]) => {
            const { args, parseError } = parseToolCallArguments(buf.rawArguments || "{}");
            const toolCall: ToolCall = {
              id: buf.id || `call_${idx}`,
              name: buf.name,
              arguments: args,
              rawArguments: buf.rawArguments,
            };
            if (parseError !== undefined) {
              toolCall.argumentsParseError = parseError;
            }
            return toolCall;
          });
      };

      for await (const event of iterateSSEEvents(response.body!)) {
        const trimmed = event.data.trim();
        if (trimmed === "[DONE]") {
          const flushed = outputFilter.finish();
          if (flushed) {
            yield {
              delta: flushed,
              role: "assistant",
              done: false,
            };
          }
          yield {
            delta: "",
            role: "assistant",
            done: true,
            toolCalls: buildAssembledToolCalls(),
            stopReason: lastStopReason,
            usage: accumulatedUsage,
          };
          return;
        }

        if (!trimmed) continue;

        let parsed: any;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }

        if (parsed?.error) {
          throwOpenAIPayloadError(parsed.error, protocol);
        }

        if (parsed.usage) {
          accumulatedUsage = parseOpenAIUsage(parsed.usage);
        }

        const choice = parsed.choices?.[0];
        const deltaContent = outputFilter.push(choice?.delta?.content ?? "");
        const deltaReasoning = reasoningDisabled
          ? ""
          : (choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? "");

        if (Array.isArray(choice?.delta?.tool_calls)) {
          for (const tcDelta of choice.delta.tool_calls) {
            const idx = typeof tcDelta?.index === "number" ? tcDelta.index : 0;
            const existing = toolCallBuffers.get(idx) ?? {
              id: "",
              name: "",
              rawArguments: "",
            };
            if (typeof tcDelta?.id === "string" && tcDelta.id.length > 0) {
              existing.id = tcDelta.id;
            }
            if (typeof tcDelta?.function?.name === "string") {
              existing.name += tcDelta.function.name;
            }
            if (typeof tcDelta?.function?.arguments === "string") {
              existing.rawArguments += tcDelta.function.arguments;
            }
            toolCallBuffers.set(idx, existing);
          }
        }

        const finishReason = choice?.finish_reason;
        if (finishReason && finishReason !== "null") {
          lastStopReason = String(finishReason);
        }

        if (!deltaContent && !deltaReasoning && !parsed.usage) {
          continue;
        }

        yield {
          delta: deltaContent,
          reasoning: deltaReasoning || undefined,
          role: "assistant",
          done: false,
          usage: accumulatedUsage,
          raw: parsed,
        };
      }

      const flushed = outputFilter.finish();
      if (flushed) {
        yield {
          delta: flushed,
          role: "assistant",
          done: false,
        };
      }
      yield {
        delta: "",
        role: "assistant",
        done: true,
        toolCalls: buildAssembledToolCalls(),
        stopReason: lastStopReason,
        usage: accumulatedUsage,
      };
    })();
  }
}

// Auto-register default "openai" protocol in ProviderManager
ProviderManager.registerProvider("openai", (cfg) => new OpenAICompatibleProvider(cfg));
