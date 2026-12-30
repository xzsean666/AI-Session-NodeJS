import type {
  ProviderChatRequest,
  ProviderChatResponse,
  ProviderChunkResponse,
  SourceCitation,
  StreamSearchEvent,
  Usage,
} from "../types/provider.js";
import type { ToolCall } from "../types/message.js";
import { parseDataUrl } from "./multimodal.js";
import {
  createProviderOutputFilter,
  stripProviderOutputMarkers,
} from "./provider-output-filter.js";
import {
  iterateSSEEvents,
  resolveReasoningSetting,
  sanitizeUnmatchedToolMessages,
} from "./utils.js";

function parseWebSearchSources(raw: unknown): Array<{ url: string; title?: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: Array<{ url: string; title?: string }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const url = typeof obj.url === "string" ? obj.url.trim() : "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : undefined;
    out.push({ url, ...(title ? { title } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

function parseWebSearchEvent(
  item: Record<string, unknown>,
  statusOverride?: StreamSearchEvent["status"],
  fallbackId?: string
): StreamSearchEvent | undefined {
  const callId =
    (typeof item.id === "string" && item.id) ||
    (typeof item.item_id === "string" && item.item_id) ||
    fallbackId ||
    "";
  if (!callId) return undefined;

  const rawStatus = statusOverride ?? (typeof item.status === "string" ? item.status : "in_progress");
  const status: StreamSearchEvent["status"] =
    rawStatus === "searching" || rawStatus === "completed" || rawStatus === "failed"
      ? rawStatus
      : "in_progress";

  const action =
    item.action && typeof item.action === "object"
      ? (item.action as Record<string, unknown>)
      : undefined;
  const queries: string[] = [];
  if (typeof action?.query === "string" && action.query.trim()) {
    queries.push(action.query.trim());
  }
  if (Array.isArray(action?.queries)) {
    for (const q of action.queries) {
      if (typeof q === "string" && q.trim() && !queries.includes(q.trim())) {
        queries.push(q.trim());
      }
    }
  }
  const query = queries[0];
  const sources = parseWebSearchSources(action?.sources);

  return {
    type: "web_search",
    callId,
    status,
    ...(query ? { query } : {}),
    ...(queries.length > 1 || Array.isArray(action?.queries) ? { queries } : {}),
    ...(sources ? { sources } : {}),
  };
}

function collectUrlCitation(
  raw: unknown,
  seenUrls: Map<string, SourceCitation>
): void {
  if (!raw || typeof raw !== "object") return;
  const ann = raw as Record<string, unknown>;
  if (ann.type !== "url_citation") return;
  const url = typeof ann.url === "string" ? ann.url.trim() : "";
  if (!url) return;
  const existing = seenUrls.get(url);
  const title = typeof ann.title === "string" && ann.title.trim() ? ann.title.trim() : undefined;
  const startIndex = typeof ann.start_index === "number" ? ann.start_index : undefined;
  const endIndex = typeof ann.end_index === "number" ? ann.end_index : undefined;
  if (!existing) {
    seenUrls.set(url, {
      url,
      ...(title ? { title } : {}),
      ...(startIndex !== undefined ? { startIndex } : {}),
      ...(endIndex !== undefined ? { endIndex } : {}),
    });
  } else if (!existing.title && title) {
    existing.title = title;
  }
}

function collectCitationsFromMessageContent(
  content: unknown,
  seenUrls: Map<string, SourceCitation>
): void {
  if (!Array.isArray(content)) return;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const pObj = part as Record<string, unknown>;
    if (Array.isArray(pObj.annotations)) {
      for (const ann of pObj.annotations) {
        collectUrlCitation(ann, seenUrls);
      }
    }
  }
}

function parseJsonObjectSafe(raw: string): {
  args: Record<string, unknown>;
  parseError?: string;
} {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown> };
    }
    return { args: {}, parseError: "Tool call arguments must be a JSON object" };
  } catch (err) {
    return { args: {}, parseError: err instanceof Error ? err.message : String(err) };
  }
}

export function parseResponsesUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const inputDetails =
    u.input_tokens_details && typeof u.input_tokens_details === "object"
      ? (u.input_tokens_details as Record<string, unknown>)
      : undefined;
  const outputDetails =
    u.output_tokens_details && typeof u.output_tokens_details === "object"
      ? (u.output_tokens_details as Record<string, unknown>)
      : undefined;
  const usage: Usage = {
    promptTokens: typeof u.input_tokens === "number" ? u.input_tokens : undefined,
    completionTokens: typeof u.output_tokens === "number" ? u.output_tokens : undefined,
    totalTokens: typeof u.total_tokens === "number" ? u.total_tokens : undefined,
  };
  if (typeof inputDetails?.cached_tokens === "number") {
    usage.cachedTokens = inputDetails.cached_tokens;
  }
  if (typeof outputDetails?.reasoning_tokens === "number") {
    usage.reasoningTokens = outputDetails.reasoning_tokens;
  }
  return usage;
}

function translateResponsesPart(
  part: unknown,
  role: "user" | "assistant" | "system" | "tool"
): Record<string, unknown> {
  if (typeof part === "string") {
    return { type: role === "assistant" ? "output_text" : "input_text", text: part };
  }
  if (!part || typeof part !== "object") {
    return { type: role === "assistant" ? "output_text" : "input_text", text: String(part ?? "") };
  }
  const obj = part as Record<string, unknown>;
  if (obj.type === "text" && typeof obj.text === "string") {
    return { type: role === "assistant" ? "output_text" : "input_text", text: obj.text };
  }
  if (obj.type === "image_url" && obj.image_url && typeof obj.image_url === "object") {
    const img = obj.image_url as { url?: string; detail?: string };
    return {
      type: "input_image",
      image_url: img.url,
      ...(img.detail ? { detail: img.detail } : {}),
    };
  }
  if (obj.type === "document" && obj.source && typeof obj.source === "object") {
    const src = obj.source as { url?: string; data?: string; mimeType?: string; filename?: string };
    const fileData =
      src.data && src.mimeType
        ? `data:${src.mimeType};base64,${src.data}`
        : src.url;
    return {
      type: "input_file",
      ...(src.filename ? { filename: src.filename } : {}),
      ...(src.url && /^https?:\/\//i.test(src.url)
        ? { file_url: src.url }
        : { file_data: fileData }),
    };
  }
  if (obj.type === "audio" && obj.source && typeof obj.source === "object") {
    const src = obj.source as { data?: string; format?: string; mimeType?: string };
    const parsed = src.data ? parseDataUrl(src.data) : null;
    const rawData = parsed ? parsed.data : src.data;
    const format =
      src.format ?? (src.mimeType?.split("/")[1]?.replace("mpeg", "mp3") || "wav");
    return {
      type: "input_audio",
      input_audio: { data: rawData, format },
    };
  }
  return obj;
}

/**
 * Builds an OpenAI `/responses` request payload from the unified `ProviderChatRequest`.
 */
export function buildResponsesPayload(params: {
  model: string;
  request: ProviderChatRequest;
  defaultReasoning?: ProviderChatRequest["reasoning"];
  customOptions: Record<string, unknown>;
  stream: boolean;
}): Record<string, unknown> {
  const { model, request, defaultReasoning, customOptions, stream } = params;
  const input: Array<Record<string, unknown>> = [];
  let instructions = request.system;

  for (const msg of sanitizeUnmatchedToolMessages(request.messages)) {
    if (msg.role === "system") {
      const txt = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      instructions = instructions ? `${instructions}\n\n${txt}` : txt;
      continue;
    }
    if (msg.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: msg.toolCallId ?? "",
        output: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
      });
      continue;
    }
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      if (typeof msg.content === "string" && msg.content.length > 0) {
        input.push({ role: "assistant", content: msg.content });
      }
      for (const tc of msg.toolCalls) {
        input.push({
          type: "function_call",
          call_id: tc.id,
          name: tc.name,
          arguments:
            typeof tc.rawArguments === "string"
              ? tc.rawArguments
              : JSON.stringify(tc.arguments ?? {}),
        });
      }
      continue;
    }
    input.push({
      role: msg.role,
      content: Array.isArray(msg.content)
        ? msg.content.map((p) => translateResponsesPart(p, msg.role))
        : msg.content,
    });
  }

  const payload: Record<string, unknown> = {
    model,
    input,
    stream,
    ...customOptions,
  };
  if (instructions && payload.instructions === undefined) {
    payload.instructions = instructions;
  }
  if (request.temperature !== undefined && payload.temperature === undefined) {
    payload.temperature = request.temperature;
  }
  if (request.maxTokens !== undefined && payload.max_output_tokens === undefined) {
    payload.max_output_tokens = request.maxTokens;
  }

  const reasoningSetting = resolveReasoningSetting(request.reasoning ?? defaultReasoning);
  if (reasoningSetting && payload.reasoning === undefined) {
    payload.reasoning = {
      effort: !reasoningSetting.enabled
        ? "none"
        : (reasoningSetting.effort ?? "medium"),
    };
  }

  const mappedFunctionTools =
    request.tools && request.tools.length > 0
      ? request.tools.map((t) => ({
          type: "function",
          name: t.name,
          description: t.description,
          parameters: t.parameters ?? { type: "object", properties: {} },
        }))
      : [];

  if (mappedFunctionTools.length > 0) {
    if (payload.tools === undefined) {
      payload.tools = mappedFunctionTools;
    } else if (Array.isArray(payload.tools)) {
      // Preserve provider-native built-in tools (e.g. web_search, file_search, code_interpreter)
      // alongside request.tools function definitions; explicit payload.tools entries win on name clash.
      const existingFunctionNames = new Set<string>();
      for (const entry of payload.tools) {
        if (entry && typeof entry === "object") {
          const obj = entry as { type?: unknown; name?: unknown };
          if (obj.type === "function" && typeof obj.name === "string") {
            existingFunctionNames.add(obj.name);
          }
        }
      }
      const additions = mappedFunctionTools.filter(
        (fnTool) => !existingFunctionNames.has(fnTool.name)
      );
      if (additions.length > 0) {
        payload.tools = [...payload.tools, ...additions];
      }
    }
  }
  if (request.toolChoice && payload.tool_choice === undefined) {
    payload.tool_choice =
      typeof request.toolChoice === "string"
        ? request.toolChoice
        : { type: "function", name: request.toolChoice.name };
  }
  if (request.responseFormat && payload.text === undefined) {
    if (request.responseFormat.type === "json_schema" && request.responseFormat.schema) {
      payload.text = {
        format: {
          type: "json_schema",
          name: request.responseFormat.name ?? "response",
          strict: request.responseFormat.strict ?? false,
          schema: request.responseFormat.schema,
        },
      };
    } else {
      payload.text = { format: { type: "json_object" } };
    }
  }

  return payload;
}

/**
 * Parses a non-streaming OpenAI `/responses` JSON payload into `ProviderChatResponse`.
 */
export function parseResponsesResponse(data: Record<string, unknown>): ProviderChatResponse {
  let content = typeof data.output_text === "string" ? data.output_text : "";
  let reasoning = "";
  const toolCalls: ToolCall[] = [];
  const searchEvents: StreamSearchEvent[] = [];
  const seenCitations = new Map<string, SourceCitation>();

  const output = Array.isArray(data.output) ? data.output : [];
  for (let i = 0; i < output.length; i++) {
    const item = output[i] as Record<string, unknown> | null;
    if (!item) continue;
    if (item.type === "function_call" && typeof item.name === "string") {
      const rawArgs = typeof item.arguments === "string" ? item.arguments : "{}";
      const { args, parseError } = parseJsonObjectSafe(rawArgs || "{}");
      toolCalls.push({
        id: typeof item.call_id === "string" ? item.call_id : `call_${i}`,
        name: item.name,
        arguments: args,
        rawArguments: rawArgs,
        ...(parseError !== undefined ? { argumentsParseError: parseError } : {}),
      });
    } else if (item.type === "web_search_call") {
      const ev = parseWebSearchEvent(item, undefined, `ws_${i}`);
      if (ev) searchEvents.push(ev);
    } else if (item.type === "reasoning" && Array.isArray(item.summary)) {
      for (const s of item.summary) {
        const sObj = s as Record<string, unknown> | null;
        if (typeof sObj?.text === "string") reasoning += sObj.text;
      }
    } else if (item.type === "message" && Array.isArray(item.content)) {
      collectCitationsFromMessageContent(item.content, seenCitations);
      if (!content) {
        for (const part of item.content) {
          const pObj = part as Record<string, unknown> | null;
          if (pObj?.type === "output_text" && typeof pObj.text === "string") {
            content += pObj.text;
          }
        }
      }
    }
  }

  const citations = seenCitations.size > 0 ? Array.from(seenCitations.values()) : undefined;
  content = stripProviderOutputMarkers(content);

  return {
    role: "assistant",
    content,
    reasoning: reasoning || undefined,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    ...(searchEvents.length > 0 ? { searchEvents } : {}),
    ...(citations ? { citations } : {}),
    stopReason:
      typeof data.status === "string"
        ? data.status === "completed" && toolCalls.length > 0
          ? "tool_calls"
          : data.status
        : undefined,
    usage: parseResponsesUsage(data.usage),
    raw: data,
  };
}

function extractOutputTextFromMessageContent(content: unknown[]): string {
  let text = "";
  for (const part of content) {
    const pObj = part as Record<string, unknown> | null;
    if (pObj?.type === "output_text" && typeof pObj.text === "string") {
      text += pObj.text;
    }
  }
  return text;
}

function appendUniqueToolCall(
  item: Record<string, unknown>,
  toolCalls: ToolCall[],
  seenCallIds: Set<string>,
): void {
  if (item.type !== "function_call" || typeof item.name !== "string") return;
  const callId = typeof item.call_id === "string" ? item.call_id : `call_${toolCalls.length}`;
  if (seenCallIds.has(callId)) return;
  seenCallIds.add(callId);
  const rawArgs = typeof item.arguments === "string" ? item.arguments : "{}";
  const { args, parseError } = parseJsonObjectSafe(rawArgs || "{}");
  toolCalls.push({
    id: callId,
    name: item.name,
    arguments: args,
    rawArguments: rawArgs,
    ...(parseError !== undefined ? { argumentsParseError: parseError } : {}),
  });
}

/**
 * Streams OpenAI `/responses` SSE events into unified `ProviderChunkResponse` items.
 */
export async function* iterateResponsesStream(
  body: ReadableStream<Uint8Array>,
  options: {
    reasoningDisabled: boolean;
    onPayloadError: (err: unknown) => never;
  }
): AsyncIterable<ProviderChunkResponse> {
  let accumulatedUsage: Usage | undefined;
  let lastStopReason: string | undefined;
  let emittedText = false;
  const toolCalls: ToolCall[] = [];
  const seenCallIds = new Set<string>();
  const seenCitations = new Map<string, SourceCitation>();
  const outputFilter = createProviderOutputFilter();

  for await (const event of iterateSSEEvents(body)) {
    const dataStr = event.data?.trim();
    if (!dataStr || dataStr === "[DONE]") continue;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(dataStr) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof parsed.type === "string" ? parsed.type : event.event;
    if (type === "error" || parsed.error) {
      options.onPayloadError(parsed.error ?? parsed);
    }

    if (type === "response.output_text.delta" && typeof parsed.delta === "string") {
      if (parsed.delta.length > 0) emittedText = true;
      const cleanDelta = outputFilter.push(parsed.delta);
      if (cleanDelta) {
        yield { delta: cleanDelta, role: "assistant", done: false, raw: parsed };
      }
    } else if (
      type === "response.output_text.done" &&
      !emittedText &&
      typeof parsed.text === "string" &&
      parsed.text.length > 0
    ) {
      emittedText = true;
      const cleanText = outputFilter.push(parsed.text);
      if (cleanText) {
        yield { delta: cleanText, role: "assistant", done: false, raw: parsed };
      }
    } else if (
      !options.reasoningDisabled &&
      type === "response.reasoning_summary_text.delta" &&
      typeof parsed.delta === "string"
    ) {
      yield { delta: "", reasoning: parsed.delta, role: "assistant", done: false, raw: parsed };
    } else if (type === "response.web_search_call.in_progress") {
      const ev = parseWebSearchEvent(parsed, "in_progress");
      if (ev) yield { delta: "", role: "assistant", done: false, searchEvent: ev, raw: parsed };
    } else if (type === "response.web_search_call.searching") {
      const ev = parseWebSearchEvent(parsed, "searching");
      if (ev) yield { delta: "", role: "assistant", done: false, searchEvent: ev, raw: parsed };
    } else if (type === "response.web_search_call.completed") {
      const ev = parseWebSearchEvent(parsed, "completed");
      if (ev) yield { delta: "", role: "assistant", done: false, searchEvent: ev, raw: parsed };
    } else if (
      type === "response.output_text.annotation.added" &&
      parsed.annotation &&
      typeof parsed.annotation === "object"
    ) {
      collectUrlCitation(parsed.annotation, seenCitations);
    } else if (
      type === "response.output_item.done" &&
      parsed.item &&
      typeof parsed.item === "object"
    ) {
      const item = parsed.item as Record<string, unknown>;
      if (item.type === "function_call" && typeof item.name === "string") {
        appendUniqueToolCall(item, toolCalls, seenCallIds);
      } else if (item.type === "web_search_call") {
        const ev = parseWebSearchEvent(item, "completed");
        if (ev) yield { delta: "", role: "assistant", done: false, searchEvent: ev, raw: parsed };
      } else if (item.type === "message" && Array.isArray(item.content)) {
        collectCitationsFromMessageContent(item.content, seenCitations);
        if (!emittedText) {
          const fallbackText = extractOutputTextFromMessageContent(item.content);
          if (fallbackText.length > 0) {
            emittedText = true;
            const cleanText = outputFilter.push(fallbackText);
            if (cleanText) {
              yield { delta: cleanText, role: "assistant", done: false, raw: parsed };
            }
          }
        }
      }
    } else if (type === "response.failed" && parsed.response && typeof parsed.response === "object") {
      const resp = parsed.response as Record<string, unknown>;
      options.onPayloadError(resp.error ?? { message: "Responses API stream failed." });
    } else if (
      (type === "response.completed" || type === "response.incomplete") &&
      parsed.response &&
      typeof parsed.response === "object"
    ) {
      const resp = parsed.response as Record<string, unknown>;
      let fallbackText = typeof resp.output_text === "string" ? resp.output_text : "";
      if (Array.isArray(resp.output)) {
        for (const outItem of resp.output) {
          if (outItem && typeof outItem === "object") {
            const obj = outItem as Record<string, unknown>;
            if (obj.type === "function_call" && typeof obj.name === "string") {
              appendUniqueToolCall(obj, toolCalls, seenCallIds);
            } else if (obj.type === "message" && Array.isArray(obj.content)) {
              collectCitationsFromMessageContent(obj.content, seenCitations);
              if (!emittedText && !fallbackText) {
                fallbackText += extractOutputTextFromMessageContent(obj.content);
              }
            }
          }
        }
      }
      if (!emittedText && fallbackText.length > 0) {
        emittedText = true;
        const cleanText = outputFilter.push(fallbackText);
        if (cleanText) {
          yield { delta: cleanText, role: "assistant", done: false, raw: parsed };
        }
      }
      accumulatedUsage = parseResponsesUsage(resp.usage) ?? accumulatedUsage;
      if (toolCalls.length > 0) {
        lastStopReason = "tool_calls";
      } else if (type === "response.incomplete") {
        const details = resp.incomplete_details as Record<string, unknown> | undefined;
        lastStopReason =
          typeof details?.reason === "string"
            ? `incomplete:${details.reason}`
            : "incomplete";
      } else {
        lastStopReason = typeof resp.status === "string" ? resp.status : "completed";
      }
      const citations = seenCitations.size > 0 ? Array.from(seenCitations.values()) : undefined;
      const flushed = outputFilter.finish();
      if (flushed) {
        yield { delta: flushed, role: "assistant", done: false };
      }
      yield {
        delta: "",
        role: "assistant",
        done: true,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        ...(citations ? { citations } : {}),
        stopReason: lastStopReason,
        usage: accumulatedUsage,
        raw: parsed,
      };
      return;
    }
  }

  const citations = seenCitations.size > 0 ? Array.from(seenCitations.values()) : undefined;
  const flushed = outputFilter.finish();
  if (flushed) {
    yield { delta: flushed, role: "assistant", done: false };
  }
  yield {
    delta: "",
    role: "assistant",
    done: true,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    ...(citations ? { citations } : {}),
    stopReason: lastStopReason,
    usage: accumulatedUsage,
  };
}
