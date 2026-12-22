import type { IProvider } from "./provider.js";
import type {
  ProviderConfig,
  ProviderChatRequest,
  ProviderChatResponse,
  ProviderChunkResponse,
} from "../types/provider.js";
import type { ToolCall } from "../types/message.js";
import { ProviderError, InvalidRequestError } from "../types/errors.js";
import {
  handleProviderHttpError,
  iterateSSEEvents,
  extractProviderRequestOptions,
  executeProviderFetch,
  resolveReasoningSetting,
} from "./utils.js";
import { ProviderManager } from "./provider-manager.js";

/**
 * Provider adapter for OpenAI and OpenAI-compatible services (vLLM, LiteLLM, Ollama, etc.)
 */
export class OpenAICompatibleProvider implements IProvider {
  public readonly protocol: string;
  private readonly config: ProviderConfig;
  private readonly baseUrl: string;

  constructor(config: ProviderConfig) {
    if (!config || !config.baseUrl) {
      throw new InvalidRequestError("OpenAICompatibleProvider requires baseUrl in config");
    }
    this.protocol = config.protocol || "openai";
    this.config = config;
    this.baseUrl = config.baseUrl;
  }

  private getChatEndpoint(): string {
    const base = this.baseUrl.replace(/\/+$/, "");
    if (base.endsWith("/chat/completions")) {
      return base;
    }
    return `${base}/chat/completions`;
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.config.headers,
    };
    if (this.config.apiKey) {
      headers["Authorization"] = `Bearer ${this.config.apiKey}`;
    }
    return headers;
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

    for (const msg of request.messages) {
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
        messages.push({ role: msg.role, content: msg.content });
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
    return rawToolCalls.map((tc: any, idx: number) => {
      const rawArgs =
        typeof tc?.function?.arguments === "string"
          ? tc.function.arguments
          : JSON.stringify(tc?.function?.arguments ?? {});
      let parsedArgs: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          parsedArgs = parsed as Record<string, unknown>;
        }
      } catch {
        parsedArgs = {};
      }
      return {
        id: tc?.id || `call_${idx}`,
        name: tc?.function?.name || "",
        arguments: parsedArgs,
        rawArguments: rawArgs,
      };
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
      throw new ProviderError("Invalid JSON response from OpenAI-compatible provider", {
        protocol: this.protocol,
        statusCode: response.status,
        cause: err,
      });
    }

    const choice = data.choices?.[0];
    const reasoningDisabled = reasoningSetting?.enabled === false;
    const rawReasoning =
      choice?.message?.reasoning_content ||
      choice?.message?.reasoning ||
      undefined;
    const reasoning = reasoningDisabled ? undefined : rawReasoning;
    const content = choice?.message?.content ?? "";
    if (reasoning && typeof data === "object" && data !== null) {
      (data as any).reasoning = reasoning;
    }
    const usage = data.usage
      ? {
          promptTokens: data.usage.prompt_tokens,
          completionTokens: data.usage.completion_tokens,
          totalTokens: data.usage.total_tokens,
        }
      : undefined;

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
      let accumulatedUsage: any = undefined;
      let lastStopReason: string | undefined;
      const toolCallBuffers = new Map<
        number,
        { id: string; name: string; rawArguments: string }
      >();

      const buildAssembledToolCalls = (): ToolCall[] | undefined => {
        if (toolCallBuffers.size === 0) return undefined;
        return Array.from(toolCallBuffers.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([idx, buf]) => {
            let parsedArgs: Record<string, unknown> = {};
            try {
              const parsed = JSON.parse(buf.rawArguments || "{}");
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                parsedArgs = parsed as Record<string, unknown>;
              }
            } catch {
              parsedArgs = {};
            }
            return {
              id: buf.id || `call_${idx}`,
              name: buf.name,
              arguments: parsedArgs,
              rawArguments: buf.rawArguments,
            };
          });
      };

      for await (const event of iterateSSEEvents(response.body!)) {
        const trimmed = event.data.trim();
        if (trimmed === "[DONE]") {
          yield {
            delta: "",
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

        if (parsed.usage) {
          accumulatedUsage = {
            promptTokens: parsed.usage.prompt_tokens,
            completionTokens: parsed.usage.completion_tokens,
            totalTokens: parsed.usage.total_tokens,
          };
        }

        const choice = parsed.choices?.[0];
        const deltaContent = choice?.delta?.content ?? "";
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
        const isDone = Boolean(finishReason && finishReason !== "null");
        if (isDone) {
          lastStopReason = String(finishReason);
        }

        if (!deltaContent && !deltaReasoning && !isDone && !parsed.usage) {
          continue;
        }

        yield {
          delta: deltaContent,
          reasoning: deltaReasoning || undefined,
          toolCalls: isDone ? buildAssembledToolCalls() : undefined,
          stopReason: isDone ? lastStopReason : undefined,
          role: "assistant",
          done: isDone,
          usage: accumulatedUsage,
          raw: parsed,
        };
      }

      yield {
        delta: "",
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
