/**
 * Generic zero-leak sanitizer for provider-internal citation/control markers that models
 * occasionally emit into visible assistant text (e.g. OpenAI Responses API PUA delimiters
 * `\uE200cite\uE202turn0search0\uE201` or legacy bracket citations like `【4:0†source】`).
 */

const PUA_MARKER_OPEN = 0xe200;
const PUA_MARKER_CLOSE = 0xe201;
const PUA_MARKER_SEP = 0xe202;
const PUA_CTRL_MIN = 0xe200;
const PUA_CTRL_MAX = 0xe20f;

const DEFAULT_MAX_PUA_BLOCK_CHARS = 2048;
const MAX_BRACKET_CITATION_CHARS = 80;

const TRUNCATED_TOKEN_HEAD_RE = /^(?:[a-zA-Z0-9_-]{1,32}(?:\uE202|$)|turn\d+)/;
const BRACKET_CITATION_FULL_RE = /^【\d+(?::\d+)?†[^】]{1,64}】$/;

function isPuaControlChar(code: number): boolean {
  return code >= PUA_CTRL_MIN && code <= PUA_CTRL_MAX;
}

function stripStrayPuaChars(text: string): string {
  let out = "";
  let changed = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isPuaControlChar(code)) {
      changed = true;
      continue;
    }
    out += text[i];
  }
  return changed ? out : text;
}

/**
 * Checks whether a partial string starting with `【` can still become a valid
 * legacy citation bracket matching `【\d+(?::\d+)?†[^】]{1,64}】`.
 */
function isBracketCitationPrefix(buf: string): boolean {
  if (!buf.startsWith("【") || buf.length > MAX_BRACKET_CITATION_CHARS) {
    return false;
  }
  if (buf.length === 1) return true;

  let i = 1;
  // Require at least one leading digit
  const digitStart = i;
  while (i < buf.length) {
    const c = buf.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      i++;
    } else {
      break;
    }
  }
  if (i === digitStart) return false;
  if (i === buf.length) return true;

  // Optional :digits
  if (buf[i] === ":") {
    i++;
    if (i === buf.length) return true;
    const subStart = i;
    while (i < buf.length) {
      const c = buf.charCodeAt(i);
      if (c >= 48 && c <= 57) {
        i++;
      } else {
        break;
      }
    }
    if (i === subStart) return false;
    if (i === buf.length) return true;
  }

  // Must see dagger † (U+2020)
  if (buf[i] !== "†") return false;
  i++;
  if (i === buf.length) return true;

  // Remainder up to 64 chars without closing bracket or newline
  let labelLen = 0;
  while (i < buf.length) {
    const ch = buf[i];
    if (ch === "】") {
      return labelLen >= 1 && i === buf.length - 1;
    }
    if (ch === "\n" || ch === "\r") return false;
    labelLen++;
    if (labelLen > 64) return false;
    i++;
  }
  return true;
}

export interface ProviderOutputFilterOptions {
  /** Safety bound for an unclosed `\uE200` block before falling back to flushing safe text. */
  maxPuaBlockChars?: number;
}

/**
 * Stateful streaming filter that removes leaked provider control/citation markers across
 * arbitrary chunk boundaries while keeping normal text latency at zero.
 */
export class ProviderOutputFilter {
  private readonly maxPuaBlockChars: number;
  private inPuaBlock = false;
  private discardingMarkerLine = false;
  private puaBuffer = "";
  private bracketBuffer = "";

  constructor(options?: ProviderOutputFilterOptions) {
    this.maxPuaBlockChars = options?.maxPuaBlockChars ?? DEFAULT_MAX_PUA_BLOCK_CHARS;
  }

  push(chunk: string): string {
    if (!chunk) return "";
    let out = "";

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      const code = chunk.charCodeAt(i);

      if (this.discardingMarkerLine) {
        if (code === PUA_MARKER_CLOSE) {
          this.discardingMarkerLine = false;
          continue;
        }
        if (code === PUA_MARKER_OPEN) {
          this.discardingMarkerLine = false;
          this.inPuaBlock = true;
          this.puaBuffer = "";
          continue;
        }
        if (ch === "\n") {
          this.discardingMarkerLine = false;
          out += "\n";
        }
        continue;
      }

      if (this.inPuaBlock) {
        if (code === PUA_MARKER_CLOSE) {
          this.inPuaBlock = false;
          this.puaBuffer = "";
          continue;
        }
        if (code === PUA_MARKER_OPEN) {
          // Malformed nested open delimiter: discard prior fragment and restart capture
          this.puaBuffer = "";
          continue;
        }

        this.puaBuffer += ch;

        // If a known citation token is missing its closing \uE201 and a blank line starts,
        // drop the unclosed marker and resume normal paragraph output.
        if (
          this.puaBuffer.endsWith("\n\n") &&
          TRUNCATED_TOKEN_HEAD_RE.test(this.puaBuffer.slice(0, -2))
        ) {
          this.inPuaBlock = false;
          this.puaBuffer = "";
          out += "\n\n";
          continue;
        }

        if (this.puaBuffer.length > this.maxPuaBlockChars) {
          const looksLikeMarker =
            this.puaBuffer.charCodeAt(0) === PUA_MARKER_SEP ||
            TRUNCATED_TOKEN_HEAD_RE.test(this.puaBuffer);
          const newlineIdx = this.puaBuffer.indexOf("\n");
          if (looksLikeMarker && newlineIdx >= 0) {
            const tail = stripStrayPuaChars(this.puaBuffer.slice(newlineIdx));
            this.inPuaBlock = false;
            this.puaBuffer = "";
            out += this.processNormalText(tail);
          } else if (looksLikeMarker) {
            // Stay discarding until \n, \uE201, or EOF so oversized marker payloads never leak.
            this.inPuaBlock = false;
            this.puaBuffer = "";
            this.discardingMarkerLine = true;
          } else {
            const safe = stripStrayPuaChars(this.puaBuffer);
            this.inPuaBlock = false;
            this.puaBuffer = "";
            out += this.processNormalText(safe);
          }
        }
        continue;
      }

      if (code === PUA_MARKER_OPEN) {
        // Flush any pending partial bracket text before entering a PUA marker
        if (this.bracketBuffer) {
          out += this.bracketBuffer;
          this.bracketBuffer = "";
        }
        this.inPuaBlock = true;
        this.puaBuffer = "";
        continue;
      }

      if (isPuaControlChar(code)) {
        // Drop stray \uE201-\uE20F delimiters outside a matched block
        continue;
      }

      out += this.processNormalChar(ch);
    }

    return out;
  }

  finish(): string {
    let out = "";

    if (this.bracketBuffer) {
      out += BRACKET_CITATION_FULL_RE.test(this.bracketBuffer) ? "" : this.bracketBuffer;
      this.bracketBuffer = "";
    }

    if (this.discardingMarkerLine) {
      this.discardingMarkerLine = false;
    }

    if (this.inPuaBlock) {
      const buf = this.puaBuffer;
      this.inPuaBlock = false;
      this.puaBuffer = "";
      const isTruncatedCitation =
        buf.length === 0 ||
        buf.charCodeAt(0) === PUA_MARKER_SEP ||
        TRUNCATED_TOKEN_HEAD_RE.test(buf);
      if (!isTruncatedCitation) {
        out += stripStrayPuaChars(buf);
      }
    }

    return out;
  }

  private processNormalText(text: string): string {
    let out = "";
    for (let i = 0; i < text.length; i++) {
      out += this.processNormalChar(text[i]);
    }
    return out;
  }

  private processNormalChar(ch: string): string {
    if (this.bracketBuffer) {
      const candidate = this.bracketBuffer + ch;
      if (BRACKET_CITATION_FULL_RE.test(candidate)) {
        this.bracketBuffer = "";
        return "";
      }
      if (isBracketCitationPrefix(candidate)) {
        this.bracketBuffer = candidate;
        return "";
      }
      // Not a citation bracket; flush buffered chars and re-evaluate current char
      const flushed = this.bracketBuffer;
      this.bracketBuffer = "";
      if (ch === "【") {
        this.bracketBuffer = "【";
        return flushed;
      }
      return flushed + ch;
    }

    if (ch === "【") {
      this.bracketBuffer = "【";
      return "";
    }

    return ch;
  }
}

export function createProviderOutputFilter(
  options?: ProviderOutputFilterOptions
): ProviderOutputFilter {
  return new ProviderOutputFilter(options);
}

/**
 * Non-streaming helper sharing the exact same state machine as `ProviderOutputFilter`.
 */
export function stripProviderOutputMarkers(
  text: string,
  options?: ProviderOutputFilterOptions
): string {
  if (!text) return text;
  // Fast path: skip allocating the filter when no trigger character is present.
  let hasTrigger = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isPuaControlChar(code) || code === 0x3010 /* 【 */) {
      hasTrigger = true;
      break;
    }
  }
  if (!hasTrigger) return text;

  const filter = createProviderOutputFilter(options);
  return filter.push(text) + filter.finish();
}
