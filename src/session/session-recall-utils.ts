import { defaultTokenEstimator } from "../context/token-estimator.js";
import { extractTextFromContent, type Message } from "../types/message.js";
import type { SessionData } from "../types/session.js";
import {
  DEFAULT_SESSION_RECALL_DEFAULTS,
  type SessionRecallEntry,
  type SessionRecallScoringConfig,
  type SessionRecallSourceTag,
} from "../types/session-recall.js";

const TRIVIAL_QUERY_RE =
  /^(?:hi|hello|hey|ok|okay|thanks|thank you|thx|yes|no|你好|您好|谢谢|好的|收到|嗯|啊|こんにちは|ありがとう|はい|いいえ)[!！?？。.、\s]*$/i;

const RECALL_STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "what", "when", "where", "which",
  "about", "into", "your", "their", "just", "like", "then", "also", "been", "were", "will",
  "would", "could", "should", "can", "did", "does", "was", "are", "is", "in", "on", "at", "to",
  "of", "it", "my", "me", "we", "you", "的", "了", "吗", "呢", "啊", "吧", "是", "在", "有",
  "我", "你", "他", "她", "们", "这", "那", "一个", "刚才", "之前", "上次", "那个", "什么",
  "帮我", "可以", "请问", "觉得", "关于", "これ", "それ", "あれ", "です", "ます", "した", "ない",
]);

const CJK_PARTICLE_SPLIT_RE = /[的了呢吗吧啊呀在和与或对把被给向从到就都也要很还再]+/g;

export interface VisibleTurnMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
}

export function isTrivialRecallQuery(query?: string): boolean {
  if (!query) return true;
  const trimmed = query.trim();
  return !trimmed || TRIVIAL_QUERY_RE.test(trimmed);
}

/**
 * Extracts only visible user/assistant text messages, excluding `system` and raw `tool` JSON payloads.
 */
export function extractVisibleMessages(messages: Message[]): VisibleTurnMessage[] {
  const out: VisibleTurnMessage[] = [];
  for (const msg of messages ?? []) {
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = extractTextFromContent(msg.content).trim();
    if (!text) continue;
    out.push({
      id: msg.id,
      role: msg.role,
      text,
      createdAt: msg.createdAt ?? 0,
    });
  }
  return out;
}

export function countVisibleTurns(visible: VisibleTurnMessage[]): number {
  let userCount = 0;
  for (const m of visible) {
    if (m.role === "user") userCount += 1;
  }
  return userCount;
}

export function truncateChars(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function computeFastTextHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function extractRecallTokens(text: string, maxTokens = 16): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];

  const push = (raw: string) => {
    const tok = raw.trim();
    if (!tok || seen.has(tok) || RECALL_STOPWORDS.has(tok)) return;
    if (/^[\x00-\x7f]+$/.test(tok) && tok.length < 2) return;
    if (!/^[\x00-\x7f]+$/.test(tok) && tok.length < 2) return;
    seen.add(tok);
    out.push(tok);
  };

  // ASCII/Latin/numeric tokens
  const latinMatches = lower.match(/[a-z0-9][a-z0-9._+-]{1,31}/g) ?? [];
  for (const m of latinMatches) {
    push(m);
    if (out.length >= maxTokens) return out;
  }

  // CJK spans split on common particles
  const cjkSpans = lower.match(/[\u3040-\u30ff\u3400-\u9fff]+/g) ?? [];
  for (const span of cjkSpans) {
    const parts = span.split(CJK_PARTICLE_SPLIT_RE).filter((p) => p.length >= 2);
    for (const p of parts) {
      push(p.slice(0, 12));
      if (out.length >= maxTokens) return out;
    }
    if (parts.length === 0 && span.length >= 2) {
      push(span.slice(0, 12));
      if (out.length >= maxTokens) return out;
    }
  }

  return out;
}

export function buildRecallFtsMatchQuery(query: string, maxTerms = 10): string {
  const tokens = extractRecallTokens(query, maxTerms);
  if (tokens.length === 0) return "";
  return tokens
    .map((t) => `"${t.replace(/"/g, '""')}"`)
    .join(" OR ");
}

export function extractLocalRecallKeywords(
  title: string,
  firstUserText: string,
  lastVisibleText: string,
  maxKeywords = 6
): string[] {
  return extractRecallTokens(`${title} ${firstUserText} ${lastVisibleText}`, maxKeywords);
}

/**
 * Checks whether a session holds substantive content worth occupying a recall slot.
 * Filters out empty sessions, system/tool-only sessions, and trivial greeting-only sessions.
 */
export function isMeaningfulSession(
  visible: VisibleTurnMessage[],
  minMeaningfulUserChars: number = DEFAULT_SESSION_RECALL_DEFAULTS.minMeaningfulUserChars
): boolean {
  if (visible.length === 0) return false;
  const userMessages = visible.filter((m) => m.role === "user");
  if (userMessages.length === 0) return false;
  const combinedUser = userMessages.map((m) => m.text).join(" ").trim();
  if (!combinedUser) return false;
  if (userMessages.length === 1 && TRIVIAL_QUERY_RE.test(combinedUser)) {
    return false;
  }
  return combinedUser.length >= minMeaningfulUserChars || userMessages.length >= 2;
}

export function resolveSessionChannel(
  metadata: Record<string, unknown> | undefined,
  channelKey: string = DEFAULT_SESSION_RECALL_DEFAULTS.scoring.channelMetadataKey
): string | undefined {
  if (!metadata) return undefined;
  const candidate = metadata[channelKey];
  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim();
  }
  return undefined;
}

/**
 * Builds a zero-cost deterministic recall entry from a `SessionData` snapshot.
 * Preserves an existing LLM summary when still present in `previous`.
 */
export function buildDeterministicRecallEntry(
  data: SessionData,
  options?: {
    previous?: SessionRecallEntry | null;
    channelMetadataKey?: string;
    minMeaningfulUserChars?: number;
    maxSearchTextChars?: number;
    maxKeywords?: number;
  }
): SessionRecallEntry {
  const visible = extractVisibleMessages(data.messages ?? []);
  const turnCount = countVisibleTurns(visible);
  const totalVisibleChars = visible.reduce((sum, m) => sum + m.text.length, 0);
  const meaningful = isMeaningfulSession(
    visible,
    options?.minMeaningfulUserChars ?? DEFAULT_SESSION_RECALL_DEFAULTS.minMeaningfulUserChars
  );

  const meta = data.metadata ?? {};
  const customTitle = typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : "";
  const pinned = meta.pinned === true;
  const channel = resolveSessionChannel(meta, options?.channelMetadataKey);

  const firstUserText = visible.find((m) => m.role === "user")?.text ?? "";
  const lastVisibleText = visible.length > 0 ? visible[visible.length - 1].text : "";
  const title = customTitle || (firstUserText ? truncateChars(firstUserText, 40) : "");

  const maxSearch = options?.maxSearchTextChars ?? 4000;
  // Keep head + tail so both opening intent and final conclusions remain searchable.
  const joinedBody = visible.map((m) => `${m.role === "user" ? "U" : "A"}: ${m.text}`).join("\n");
  const searchText =
    joinedBody.length <= maxSearch
      ? joinedBody
      : `${joinedBody.slice(0, Math.floor(maxSearch * 0.45))}\n…\n${joinedBody.slice(-Math.floor(maxSearch * 0.5))}`;

  const contentHash = computeFastTextHash(
    `${title}\0${channel ?? ""}\0${pinned ? 1 : 0}\0${visible.length}\0${searchText}`
  );

  const prev = options?.previous;
  let summary = "";
  let summarySource: SessionRecallEntry["summarySource"] = "fallback";
  let keywords: string[] = extractLocalRecallKeywords(
    title,
    firstUserText,
    lastVisibleText,
    options?.maxKeywords ?? DEFAULT_SESSION_RECALL_DEFAULTS.summary.maxKeywords
  );
  const summaryTurnCount = prev?.summaryTurnCount ?? 0;
  const summaryUpdatedAt = prev?.summaryUpdatedAt ?? 0;

  if (prev?.summary && prev.summarySource === "llm") {
    summary = prev.summary;
    summarySource = "llm";
    if (prev.keywords.length > 0) {
      keywords = [...prev.keywords];
    }
  } else if (typeof data.summary === "string" && data.summary.trim()) {
    summary = truncateChars(data.summary, DEFAULT_SESSION_RECALL_DEFAULTS.summary.maxSummaryLength);
    summarySource = "context_summary";
  } else {
    const parts: string[] = [];
    if (firstUserText) parts.push(truncateChars(firstUserText, 64));
    if (lastVisibleText && lastVisibleText !== firstUserText) {
      parts.push(truncateChars(lastVisibleText, 64));
    }
    summary = truncateChars(parts.join(" | "), DEFAULT_SESSION_RECALL_DEFAULTS.summary.maxSummaryLength);
  }

  return {
    userId: data.userId,
    sessionId: data.sessionId,
    title,
    summary,
    summarySource,
    keywords,
    channel,
    pinned,
    visibleMessageCount: visible.length,
    turnCount,
    totalVisibleChars,
    meaningful,
    firstUserText: truncateChars(firstUserText, 160),
    lastVisibleText: truncateChars(lastVisibleText, 160),
    searchText,
    summaryTurnCount,
    summaryUpdatedAt,
    contentHash,
    vectorHash: prev?.vectorHash ?? "",
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

export function computeRecencyScore(
  updatedAt: number,
  now: number,
  halfLifeDays: number = DEFAULT_SESSION_RECALL_DEFAULTS.scoring.halfLifeDays,
  floor: number = DEFAULT_SESSION_RECALL_DEFAULTS.scoring.recencyFloor
): number {
  const ageDays = Math.max(0, (now - updatedAt) / 86_400_000);
  const safeHalfLife = Math.max(0.25, halfLifeDays);
  const decayed = Math.exp((-Math.LN2 * ageDays) / safeHalfLife);
  return Math.max(floor, Math.min(1, decayed));
}

export function computeSalienceScore(
  entry: Pick<SessionRecallEntry, "pinned" | "turnCount">,
  pinnedBoost: number = DEFAULT_SESSION_RECALL_DEFAULTS.scoring.pinnedBoost
): number {
  // Log-normalized turn count saturates smoothly around ~15 turns.
  const turnScore = Math.min(1, Math.log1p(Math.max(0, entry.turnCount)) / Math.log1p(15));
  return Math.min(1, turnScore * 0.65 + (entry.pinned ? pinnedBoost : 0));
}

export function computeSessionRecallScore(params: {
  entry: SessionRecallEntry;
  relevanceScore: number;
  mode: "query" | "recent";
  now?: number;
  scoring?: SessionRecallScoringConfig;
  channelWeightsOverride?: Record<string, number>;
  scoreBoost?: (entry: SessionRecallEntry) => number;
}): {
  score: number;
  relevanceScore: number;
  recencyScore: number;
  salienceScore: number;
} {
  const now = params.now ?? Date.now();
  const s = params.scoring ?? {};
  const d = DEFAULT_SESSION_RECALL_DEFAULTS.scoring;

  const recencyScore = computeRecencyScore(
    params.entry.updatedAt,
    now,
    s.halfLifeDays ?? d.halfLifeDays,
    s.recencyFloor ?? d.recencyFloor
  );
  const salienceScore = computeSalienceScore(params.entry, s.pinnedBoost ?? d.pinnedBoost);
  const rel = Math.max(0, Math.min(1, params.relevanceScore));

  let base: number;
  if (params.mode === "recent") {
    const rw = s.recentModeRecencyWeight ?? d.recentModeRecencyWeight;
    const sw = s.recentModeSalienceWeight ?? d.recentModeSalienceWeight;
    base = rw * recencyScore + sw * salienceScore;
  } else {
    const relW = s.relevanceWeight ?? d.relevanceWeight;
    const recW = s.recencyWeight ?? d.recencyWeight;
    const salW = s.salienceWeight ?? d.salienceWeight;
    base = relW * rel + recW * recencyScore + salW * salienceScore;
  }

  const weights = params.channelWeightsOverride ?? s.channelWeights;
  const channelMult =
    params.entry.channel && weights && weights[params.entry.channel] !== undefined
      ? Math.max(0, weights[params.entry.channel])
      : 1;

  let boost = 0;
  if (params.scoreBoost) {
    try {
      const b = params.scoreBoost(params.entry);
      if (typeof b === "number" && Number.isFinite(b)) boost = b;
    } catch {
      // fail-open
    }
  }

  const score = Math.max(0, Math.min(1.5, base * channelMult + boost));
  return { score, relevanceScore: rel, recencyScore, salienceScore };
}

export function formatRelativeTime(timestamp: number, now: number = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (diffSec < 60) return "just_now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m_ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h_ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d_ago`;
}

export function formatSessionIndexLine(
  entry: SessionRecallEntry,
  source: SessionRecallSourceTag,
  options?: { loadedBody?: boolean; now?: number }
): string {
  const tags: string[] = [source];
  if (entry.channel) tags.push(entry.channel);
  if (entry.pinned) tags.push("pinned");
  if (options?.loadedBody) tags.push("loaded");
  const relTime = formatRelativeTime(entry.updatedAt, options?.now);
  const label = truncateChars(entry.summary || entry.title || entry.firstUserText, 110);
  return `- [id=${entry.sessionId} tag=${tags.join(",")} time=${relTime} turns=${entry.turnCount}] ${label}`;
}

export function buildCompactSessionSnippet(
  messages: Message[],
  entry: Pick<SessionRecallEntry, "title" | "summary" | "channel" | "pinned" | "turnCount">,
  options?: { query?: string; maxTokens?: number; recentMessages?: number }
): { text: string; tokens: number; truncated: boolean } {
  const maxTokens = Math.max(80, options?.maxTokens ?? DEFAULT_SESSION_RECALL_DEFAULTS.maxContextTokens);
  const recentKeep = Math.max(2, options?.recentMessages ?? 6);
  const visible = extractVisibleMessages(messages);

  const headerLines: string[] = [];
  if (entry.title) headerLines.push(`Title: ${entry.title}`);
  if (entry.summary) headerLines.push(`Summary: ${entry.summary}`);
  const metaParts: string[] = [`turns=${entry.turnCount}`];
  if (entry.channel) metaParts.push(`channel=${entry.channel}`);
  if (entry.pinned) metaParts.push("pinned=true");
  headerLines.push(`Meta: ${metaParts.join(" ")}`);

  const header = headerLines.join("\n");
  let usedTokens = defaultTokenEstimator(header);
  let truncated = false;

  if (visible.length === 0 || usedTokens >= maxTokens) {
    return {
      text: usedTokens > maxTokens ? truncateToTokenBudget(header, maxTokens) : header,
      tokens: Math.min(usedTokens, maxTokens),
      truncated: usedTokens > maxTokens,
    };
  }

  const chosen = new Set<number>();
  // Always keep the most recent visible messages first.
  for (let i = Math.max(0, visible.length - recentKeep); i < visible.length; i += 1) {
    chosen.add(i);
  }

  // If a query is given, also pull matching earlier turns.
  const qTokens = options?.query ? extractRecallTokens(options.query, 10) : [];
  if (qTokens.length > 0) {
    const scored: Array<{ idx: number; hits: number }> = [];
    for (let i = 0; i < visible.length; i += 1) {
      if (chosen.has(i)) continue;
      const lower = visible[i].text.toLowerCase();
      let hits = 0;
      for (const qt of qTokens) {
        if (lower.includes(qt)) hits += 1;
      }
      if (hits > 0) scored.push({ idx: i, hits });
    }
    scored.sort((a, b) => b.hits - a.hits || b.idx - a.idx);
    for (const s of scored.slice(0, 6)) {
      chosen.add(s.idx);
    }
  }

  // Pack selected messages chronologically within the remaining token budget.
  const orderedIndices = Array.from(chosen).sort((a, b) => b - a);
  const selectedLines: Array<{ idx: number; line: string }> = [];

  for (const idx of orderedIndices) {
    const msg = visible[idx];
    const cleanText = msg.text.replace(/\s+/g, " ").trim();
    if (cleanText.length > 500) {
      truncated = true;
    }
    const line = `${msg.role === "user" ? "User" : "Assistant"}: ${truncateChars(cleanText, 500)}`;
    const lineTokens = defaultTokenEstimator(`${line}\n`);
    if (usedTokens + lineTokens > maxTokens) {
      truncated = true;
      continue;
    }
    usedTokens += lineTokens;
    selectedLines.push({ idx, line });
  }

  if (selectedLines.length < visible.length) {
    truncated = true;
  }
  selectedLines.sort((a, b) => a.idx - b.idx);
  const body = selectedLines.map((s) => s.line).join("\n");
  const text = body ? `${header}\n---\n${body}` : header;
  return {
    text,
    tokens: defaultTokenEstimator(text),
    truncated,
  };
}

export function truncateToTokenBudget(text: string, maxTokens: number): string {
  if (!text || maxTokens <= 0) return "";
  if (defaultTokenEstimator(text) <= maxTokens) return text;
  let lo = 1;
  let hi = text.length;
  let best = "";
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = `${text.slice(0, mid).trimEnd()}…`;
    if (defaultTokenEstimator(candidate) <= maxTokens) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}
