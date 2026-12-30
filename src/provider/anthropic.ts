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

function throwAnthropicStreamError(errorPayload: unknown, protocol: string): never {
  let message = `Anthropic stream error: ${typeof errorPayload === "string" ? errorPayload : JSON.stringify(errorPayload)}`;
  let errType = "";

  if (errorPayload && typeof errorPayload === "object") {
    const errObj = errorPayload as Record<string, unknown>;
    if (typeof errObj.message === "string") {
      message = errObj.message;
    }
    if (typeof errObj.type === "string") {
      errType = errObj.type;
    }
  }

  const options = {
    protocol,
    rawError: errorPayload,
  };

  if (errType === "rate_limit_error") {
    throw new RateLimitError(message, options);
  }
  throw new ProviderError(message, options);
}

/**
 * Provider adapter for Anthropic Claude API and compatible proxies.
 */
export class AnthropicProvider implements IProvider {
  public readonly protocol: string;
  private readonly config: ProviderConfig;
  private readonly baseUrl: string;

  constructor(config: ProviderConfig) {
    if (!config || !config.baseUrl) {
      throw new InvalidRequestError("AnthropicProvider requires baseUrl in config");
    }
    this.protocol = config.protocol || "anthropic";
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

  private getMessagesEndpoint(): string {
    try {
      const parsed = new URL(this.baseUrl);
      const normalizedPath = parsed.pathname.replace(/\/+$/, "");
      if (normalizedPath.endsWith("/messages")) {
        parsed.pathname = normalizedPath;
        return parsed.toString();
      }
      if (normalizedPath.endsWith("/v1")) {
        return appendEndpointUrl(this.baseUrl, "/messages");
      }
      return appendEndpointUrl(this.baseUrl, "/v1/messages");
    } catch {
      const stripped = this.baseUrl.replace(/[?#].*$/, "").replace(/\/+$/, "");
      if (stripped.endsWith("/messages")) {
        return this.baseUrl;
      }
      if (stripped.endsWith("/v1")) {
        return appendEndpointUrl(this.baseUrl, "/messages");
      }
      return appendEndpointUrl(this.baseUrl, "/v1/messages");
    }
  }

  private getHeaders(): Record<string, string> {
    return mergeHeaders(
      {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      this.config.headers,
      this.config.apiKey ? { "x-api-key": this.config.apiKey } : undefined
    );
  }

  private extractSystemAndMessages(request: ProviderChatRequest): {
    system?: string;
    messages: Array<{ role: "user" | "assistant"; content: any }>;
  } {
    let system = request.system;
    const messages: Array<{ role: "user" | "assistant"; content: any }> = [];

    for (const msg of sanitizeUnmatchedToolMessages(request.messages)) {
      if (msg.role === "system") {
        const txt = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
        if (!system) {
          system = txt;
        } else {
          system = `${system}\n\n${txt}`;
        }
      } else if (msg.role === "tool") {
        const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
        messages.push({
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: msg.toolCallId ?? "",
              content: text,
            },
          ],
        });
      } else if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
        const parts: Array<any> = [];
        if (typeof msg.content === "string" && msg.content.length > 0) {
          parts.push({ type: "text", text: msg.content });
        }
        for (const tc of msg.toolCalls) {
          parts.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: tc.arguments ?? {},
          });
        }
        messages.push({
          role: "assistant",
          content: parts,
        });
      } else {
        let content: any = msg.content;
        if (Array.isArray(msg.content)) {
          content = msg.content.map((item) => {
            if (item && typeof item === "object" && (item as any).type === "image_url" && (item as any).image_url?.url) {
              const url = (item as any).image_url.url;
              const parsed = parseDataUrl(url);
              if (parsed) {
                return {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: parsed.mimeType,
                    data: parsed.data,
                  },
                };
              } else if (/^https?:\/\//i.test(url)) {
                return {
                  type: "image",
                  source: {
                    type: "url",
                    url,
                  },
                };
              }
            }
            if (
              item &&
              typeof item === "object" &&
              (item as { type?: unknown }).type === "document" &&
              (item as { source?: unknown }).source &&
              typeof (item as { source?: unknown }).source === "object"
            ) {
              const src = (item as { source: { url?: string; data?: string; mimeType?: string } })
                .source;
              if (src.data) {
                return {
                  type: "document",
                  source: {
                    type: "base64",
                    media_type: src.mimeType || "application/pdf",
                    data: src.data,
                  },
                };
              }
              if (src.url && /^https?:\/\//i.test(src.url)) {
                return {
                  type: "document",
                  source: {
                    type: "url",
                    url: src.url,
                  },
                };
              }
            }
            return item;
          });
        }
        messages.push({
          role: msg.role as "user" | "assistant",
          content,
        });
      }
    }

    // Merge consecutive messages with the same role (Anthropic requires strict user/assistant alternation)
    const mergedMessages: Array<{ role: "user" | "assistant"; content: any }> = [];
    for (const msg of messages) {
      if (mergedMessages.length > 0 && mergedMessages[mergedMessages.length - 1].role === msg.role) {
        const prev = mergedMessages[mergedMessages.length - 1];
        if (typeof prev.content === "string" && typeof msg.content === "string") {
          prev.content = `${prev.content}\n\n${msg.content}`;
        } else {
          const prevParts = Array.isArray(prev.content) ? prev.content : [{ type: "text", text: String(prev.content) }];
          const currParts = Array.isArray(msg.content) ? msg.content : [{ type: "text", text: String(msg.content) }];
          prev.content = [...prevParts, ...currParts];
        }
      } else {
        mergedMessages.push({ ...msg });
      }
    }

    // Anthropic requires the first message to be "user"
    if (mergedMessages.length > 0 && mergedMessages[0].role === "assistant") {
      mergedMessages.unshift({ role: "user", content: "Continue." });
    }

    return { system, messages: mergedMessages };
  }

  async chat(request: ProviderChatRequest): Promise<ProviderChatResponse> {
    const fetchFn = this.config.fetch ?? globalThis.fetch;
    const endpoint = this.getMessagesEndpoint();
    const headers = this.getHeaders();
    const model = request.model ?? this.config.model;

    if (!model) {
      throw new InvalidRequestError("Model must be specified in request or provider config");
    }

    const { system, messages } = this.extractSystemAndMessages(request);

    const { customOptions, retries, retryDelayMs, timeoutMs } = extractProviderRequestOptions(
      this.config,
      request
    );

    const reasoningSetting = resolveReasoningSetting(request.reasoning ?? this.config.reasoning);
    const payload: Record<string, unknown> = {
      model,
      max_tokens: request.maxTokens ?? 4096,
      messages,
      stream: false,
      ...customOptions,
    };

    if (reasoningSetting && payload.thinking === undefined) {
      if (!reasoningSetting.enabled) {
        payload.thinking = { type: "disabled" };
      } else {
        const rawBudget =
          reasoningSetting.budgetTokens ?? reasoningEffortToBudgetTokens(reasoningSetting.effort);
        const budget = Math.max(1024, rawBudget);
        payload.thinking = { type: "enabled", budget_tokens: budget };
        if (Number(payload.max_tokens) <= budget) {
          payload.max_tokens = budget + 1024;
        }
      }
    }

    const thinkingObj =
      payload.thinking && typeof payload.thinking === "object"
        ? (payload.thinking as Record<string, unknown>)
        : undefined;
    const thinkingEnabled = thinkingObj?.type === "enabled";
    if (thinkingEnabled && thinkingObj) {
      if (typeof thinkingObj.budget_tokens === "number") {
        const clampedBudget = Math.max(1024, thinkingObj.budget_tokens);
        payload.thinking = { ...thinkingObj, budget_tokens: clampedBudget };
        if (Number(payload.max_tokens) <= clampedBudget) {
          payload.max_tokens = clampedBudget + 1024;
        }
      }
      if (payload.temperature !== undefined && payload.temperature !== 1) {
        delete payload.temperature;
      }
    }

    const enableCache = request.cacheControl ?? this.config.cacheControl ?? false;
    if (system) {
      payload.system = enableCache
        ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }]
        : system;
    }
    if (enableCache && Array.isArray(messages) && messages.length >= 2) {
      // Cache conversation history prefix up to the penultimate turn (stays within 4-breakpoint limit)
      const targetIdx = messages.length - 2;
      const targetMsg = messages[targetIdx];
      const nextContent =
        typeof targetMsg.content === "string"
          ? [{ type: "text", text: targetMsg.content, cache_control: { type: "ephemeral" } }]
          : Array.isArray(targetMsg.content) && targetMsg.content.length > 0
            ? targetMsg.content.map((b, i) =>
                i === targetMsg.content.length - 1 && b && typeof b === "object"
                  ? { ...b, cache_control: { type: "ephemeral" } }
                  : b
              )
            : targetMsg.content;
      payload.messages = messages.map((m, i) =>
        i === targetIdx ? { ...m, content: nextContent } : m
      );
    }
    // Anthropic rejects non-1 temperature when extended thinking is enabled
    if (request.temperature !== undefined && (!thinkingEnabled || request.temperature === 1)) {
      payload.temperature = request.temperature;
    }

    if (request.tools && request.tools.length > 0 && payload.tools === undefined) {
      const mappedTools: Array<Record<string, unknown>> = request.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters ?? { type: "object", properties: {} },
      }));
      if (enableCache) {
        mappedTools[mappedTools.length - 1].cache_control = { type: "ephemeral" };
      }
      payload.tools = mappedTools;
    }
    if (request.toolChoice && payload.tool_choice === undefined && payload.tools !== undefined) {
      if (request.toolChoice === "auto") {
        payload.tool_choice = { type: "auto" };
      } else if (request.toolChoice === "none") {
        payload.tool_choice = { type: "none" };
      } else if (request.toolChoice === "required") {
        payload.tool_choice = { type: "any" };
      } else if (typeof request.toolChoice === "object") {
        payload.tool_choice = { type: "tool", name: request.toolChoice.name };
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
      throw new ProviderError("Invalid JSON response from Anthropic provider", {
        protocol: this.protocol,
        statusCode: response.status,
        cause: err,
      });
    }

    const blocks: any[] = Array.isArray(data.content) ? data.content : [];
    const textContent = blocks
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("");
    const joinedThinking = blocks
      .filter((c) => c && c.type === "thinking" && typeof c.thinking === "string")
      .map((c) => c.thinking)
      .join("");
    const thinkingContent =
      reasoningSetting?.enabled === false
        ? undefined
        : joinedThinking || undefined;

    const toolUseBlocks = blocks.filter((c) => c && c.type === "tool_use");
    const toolCalls: ToolCall[] | undefined =
      toolUseBlocks.length > 0
        ? toolUseBlocks.map((b, idx) => ({
            id: b.id || `toolu_${idx}`,
            name: b.name || "",
            arguments:
              b.input && typeof b.input === "object" && !Array.isArray(b.input)
                ? (b.input as Record<string, unknown>)
                : {},
          }))
        : undefined;

    let usage: Usage | undefined;
    if (data.usage) {
      const input = data.usage.input_tokens ?? 0;
      const cacheRead = data.usage.cache_read_input_tokens ?? 0;
      const cacheCreation = data.usage.cache_creation_input_tokens ?? 0;
      const promptTokens = input + cacheRead + cacheCreation;
      const completionTokens = data.usage.output_tokens ?? 0;
      const totalTokens = promptTokens + completionTokens;
      usage = {
        promptTokens,
        completionTokens,
        totalTokens,
        ...(cacheRead > 0 ? { cachedTokens: cacheRead } : {}),
        ...(cacheCreation > 0 ? { cacheCreationTokens: cacheCreation } : {}),
      };
    }

    return {
      role: "assistant",
      content: textContent,
      reasoning: thinkingContent,
      toolCalls,
      stopReason: data.stop_reason ?? undefined,
      usage,
      raw: data,
    };
  }

  async chatStream(request: ProviderChatRequest): Promise<AsyncIterable<ProviderChunkResponse>> {
    const fetchFn = this.config.fetch ?? globalThis.fetch;
    const endpoint = this.getMessagesEndpoint();
    const headers = this.getHeaders();
    const model = request.model ?? this.config.model;

    if (!model) {
      throw new InvalidRequestError("Model must be specified in request or provider config");
    }

    const { system, messages } = this.extractSystemAndMessages(request);

    const { customOptions, retries, retryDelayMs, timeoutMs } = extractProviderRequestOptions(
      this.config,
      request
    );

    const reasoningSetting = resolveReasoningSetting(request.reasoning ?? this.config.reasoning);
    const reasoningDisabled = reasoningSetting?.enabled === false;
    const payload: Record<string, unknown> = {
      model,
      max_tokens: request.maxTokens ?? 4096,
      messages,
      stream: true,
      ...customOptions,
    };

    if (reasoningSetting && payload.thinking === undefined) {
      if (!reasoningSetting.enabled) {
        payload.thinking = { type: "disabled" };
      } else {
        const rawBudget =
          reasoningSetting.budgetTokens ?? reasoningEffortToBudgetTokens(reasoningSetting.effort);
        const budget = Math.max(1024, rawBudget);
        payload.thinking = { type: "enabled", budget_tokens: budget };
        if (Number(payload.max_tokens) <= budget) {
          payload.max_tokens = budget + 1024;
        }
      }
    }

    const thinkingObj =
      payload.thinking && typeof payload.thinking === "object"
        ? (payload.thinking as Record<string, unknown>)
        : undefined;
    const thinkingEnabled = thinkingObj?.type === "enabled";
    if (thinkingEnabled && thinkingObj) {
      if (typeof thinkingObj.budget_tokens === "number") {
        const clampedBudget = Math.max(1024, thinkingObj.budget_tokens);
        payload.thinking = { ...thinkingObj, budget_tokens: clampedBudget };
        if (Number(payload.max_tokens) <= clampedBudget) {
          payload.max_tokens = clampedBudget + 1024;
        }
      }
      if (payload.temperature !== undefined && payload.temperature !== 1) {
        delete payload.temperature;
      }
    }

    const enableCache = request.cacheControl ?? this.config.cacheControl ?? false;
    if (system) {
      payload.system = enableCache
        ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }]
        : system;
    }
    if (enableCache && Array.isArray(messages) && messages.length >= 2) {
      // Cache conversation history prefix up to the penultimate turn (stays within 4-breakpoint limit)
      const targetIdx = messages.length - 2;
      const targetMsg = messages[targetIdx];
      const nextContent =
        typeof targetMsg.content === "string"
          ? [{ type: "text", text: targetMsg.content, cache_control: { type: "ephemeral" } }]
          : Array.isArray(targetMsg.content) && targetMsg.content.length > 0
            ? targetMsg.content.map((b, i) =>
                i === targetMsg.content.length - 1 && b && typeof b === "object"
                  ? { ...b, cache_control: { type: "ephemeral" } }
                  : b
              )
            : targetMsg.content;
      payload.messages = messages.map((m, i) =>
        i === targetIdx ? { ...m, content: nextContent } : m
      );
    }
    if (request.temperature !== undefined && (!thinkingEnabled || request.temperature === 1)) {
      payload.temperature = request.temperature;
    }

    if (request.tools && request.tools.length > 0 && payload.tools === undefined) {
      const mappedTools: Array<Record<string, unknown>> = request.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters ?? { type: "object", properties: {} },
      }));
      if (enableCache) {
        mappedTools[mappedTools.length - 1].cache_control = { type: "ephemeral" };
      }
      payload.tools = mappedTools;
    }
    if (request.toolChoice && payload.tool_choice === undefined && payload.tools !== undefined) {
      if (request.toolChoice === "auto") {
        payload.tool_choice = { type: "auto" };
      } else if (request.toolChoice === "none") {
        payload.tool_choice = { type: "none" };
      } else if (request.toolChoice === "required") {
        payload.tool_choice = { type: "any" };
      } else if (typeof request.toolChoice === "object") {
        payload.tool_choice = { type: "tool", name: request.toolChoice.name };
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
      let promptTokens = 0;
      let completionTokens = 0;
      let cachedTokens = 0;
      let cacheCreationTokens = 0;
      let stopReason: string | undefined;
      const toolBlocks = new Map<number, { id: string; name: string; inputJson: string }>();

      const buildAssembledToolCalls = (): ToolCall[] | undefined => {
        if (toolBlocks.size === 0) return undefined;
        return Array.from(toolBlocks.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([idx, block]) => {
            let parsedArgs: Record<string, unknown> = {};
            let parseError: string | undefined;
            try {
              const parsed = JSON.parse(block.inputJson || "{}");
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                parsedArgs = parsed as Record<string, unknown>;
              } else {
                parseError = "Tool call arguments must be a JSON object";
              }
            } catch (err) {
              parsedArgs = {};
              parseError = err instanceof Error ? err.message : String(err);
            }
            const toolCall: ToolCall = {
              id: block.id || `toolu_${idx}`,
              name: block.name,
              arguments: parsedArgs,
              rawArguments: block.inputJson || undefined,
            };
            if (parseError !== undefined) {
              toolCall.argumentsParseError = parseError;
            }
            return toolCall;
          });
      };

      for await (const event of iterateSSEEvents(response.body!)) {
        const eventType = event.event || "";
        const dataStr = event.data?.trim();

        if (eventType === "error") {
          let errPayload: unknown = dataStr;
          try {
            const parsedErr = dataStr ? JSON.parse(dataStr) : undefined;
            errPayload = parsedErr?.error ?? parsedErr ?? dataStr;
          } catch {
            // keep raw string
          }
          throwAnthropicStreamError(errPayload, protocol);
        }

        if (!dataStr) continue;

        let parsed: any;
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          continue;
        }

        if (parsed?.type === "error") {
          throwAnthropicStreamError(parsed.error ?? parsed, protocol);
        }

        if (parsed.type === "message_start" && parsed.message?.usage) {
          const u = parsed.message.usage;
          cachedTokens = u.cache_read_input_tokens ?? 0;
          cacheCreationTokens = u.cache_creation_input_tokens ?? 0;
          promptTokens = (u.input_tokens ?? 0) + cachedTokens + cacheCreationTokens;
        }

        if (
          parsed.type === "content_block_start" &&
          parsed.content_block?.type === "tool_use"
        ) {
          const idx = typeof parsed.index === "number" ? parsed.index : toolBlocks.size;
          const initialInput =
            parsed.content_block.input &&
            typeof parsed.content_block.input === "object" &&
            Object.keys(parsed.content_block.input).length > 0
              ? JSON.stringify(parsed.content_block.input)
              : "";
          toolBlocks.set(idx, {
            id: parsed.content_block.id || `toolu_${idx}`,
            name: parsed.content_block.name || "",
            inputJson: initialInput,
          });
        } else if (
          parsed.type === "content_block_delta" &&
          parsed.delta?.type === "input_json_delta" &&
          typeof parsed.delta?.partial_json === "string"
        ) {
          const idx = typeof parsed.index === "number" ? parsed.index : 0;
          const block = toolBlocks.get(idx);
          if (block) {
            block.inputJson += parsed.delta.partial_json;
          }
        } else if (parsed.type === "content_block_delta" && parsed.delta?.text) {
          yield {
            delta: parsed.delta.text,
            role: "assistant",
            done: false,
            raw: parsed,
          };
        } else if (
          !reasoningDisabled &&
          parsed.type === "content_block_delta" &&
          parsed.delta?.thinking
        ) {
          yield {
            delta: "",
            reasoning: parsed.delta.thinking,
            role: "assistant",
            done: false,
            raw: parsed,
          };
        }

        if (parsed.type === "message_delta") {
          if (parsed.usage) {
            completionTokens = parsed.usage.output_tokens ?? completionTokens;
          }
          if (typeof parsed.delta?.stop_reason === "string") {
            stopReason = parsed.delta.stop_reason;
          }
        }

        if (parsed.type === "message_stop") {
          yield {
            delta: "",
            role: "assistant",
            done: true,
            toolCalls: buildAssembledToolCalls(),
            stopReason,
            usage: {
              promptTokens,
              completionTokens,
              totalTokens: promptTokens + completionTokens,
              ...(cachedTokens > 0 ? { cachedTokens } : {}),
              ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
            },
            raw: parsed,
          };
          return;
        }
      }

      // Emit final done chunk if stream closed without explicit message_stop event
      yield {
        delta: "",
        role: "assistant",
        done: true,
        toolCalls: buildAssembledToolCalls(),
        stopReason,
        usage:
          promptTokens > 0 || completionTokens > 0
            ? {
                promptTokens,
                completionTokens,
                totalTokens: promptTokens + completionTokens,
                ...(cachedTokens > 0 ? { cachedTokens } : {}),
                ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
              }
            : undefined,
      };
    })();
  }
}

// Auto-register default "anthropic" protocol in ProviderManager
ProviderManager.registerProvider("anthropic", (cfg) => new AnthropicProvider(cfg));
