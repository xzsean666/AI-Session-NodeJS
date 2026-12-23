import { InvalidRequestError } from "../types/errors.js";
import {
  DEFAULT_MEMORY_END_TAG,
  DEFAULT_MEMORY_START_TAG,
  type MemoryBoundaryTags,
} from "../types/memory.js";

const DEFAULT_MAX_CAPTURE_CHARS = 65_536;
const MAX_FENCE_LINE_BUFFER = 512;

export interface MemoryStreamFilterOptions extends MemoryBoundaryTags {
  /** Maximum number of characters buffered inside a single captured memory block (default: 65536). */
  maxCaptureChars?: number;
}

/**
 * Resolves start and end boundary marker strings, optionally appending a nonce suffix.
 */
export function resolveBoundaryTags(options?: MemoryBoundaryTags): {
  startTag: string;
  endTag: string;
} {
  const baseStart = options?.startTag ?? DEFAULT_MEMORY_START_TAG;
  const baseEnd = options?.endTag ?? DEFAULT_MEMORY_END_TAG;
  if (options?.nonce) {
    const safeNonce = options.nonce.trim();
    if (safeNonce.length > 0) {
      return {
        startTag: `${baseStart}:${safeNonce}`,
        endTag: `${baseEnd}:${safeNonce}`,
      };
    }
  }
  return { startTag: baseStart, endTag: baseEnd };
}

type FilterState = "NORMAL" | "MAYBE_START" | "CAPTURING" | "DONE_CAPTURED";

export interface MemoryStreamFilterResult {
  /** Clean text safe for client delivery and session history. */
  cleanText: string;
  /** Captured JSON payload inside the last valid boundary block, or null if none. */
  capturedJson: string | null;
  /** True when stream ended while still inside an unclosed memory block. */
  truncated: boolean;
  /** True when at least one complete boundary block was captured and stripped. */
  hadMemoryBlock: boolean;
}

/**
 * Zero-leak streaming state machine that strips hidden memory blocks
 * (`<<<AI_MEMORY>>>...<<<END_AI_MEMORY>>>`) across arbitrary chunk boundaries.
 *
 * Guarantees:
 * - Zero leakage even with 1-character chunk splits.
 * - False-prefix holdback is flushed verbatim without losing text.
 * - Markdown code fences (``` / ~~~) protect example tags inside code blocks.
 * - Unclosed blocks at EOF/abort are swallowed and marked `truncated: true`.
 * - Multiple complete blocks: none leak; the last complete block is returned.
 */
export class MemoryStreamFilter {
  public readonly startTag: string;
  public readonly endTag: string;
  private readonly maxCaptureChars: number;

  private state: FilterState = "NORMAL";
  private pending = "";
  private captureBuffer = "";
  private captureTail = "";
  private captureTruncated = false;
  private nestingDepth = 0;
  private lastCompleteJson: string | null = null;
  private cleanChunks: string[] = [];
  private hadBlock = false;
  private truncated = false;

  // Line & Markdown fence tracking
  private atLineStart = true;
  private lineStartBuffer = "";
  private activeFence: { char: "`" | "~"; len: number } | null = null;

  constructor(options?: MemoryStreamFilterOptions) {
    const tags = resolveBoundaryTags(options);
    if (!tags.startTag || !tags.endTag) {
      throw new InvalidRequestError("Memory boundary tags must be non-empty strings");
    }
    if (tags.startTag.includes(tags.endTag) || tags.endTag.includes(tags.startTag)) {
      throw new InvalidRequestError("Memory startTag and endTag must not contain each other");
    }
    this.startTag = tags.startTag;
    this.endTag = tags.endTag;
    this.maxCaptureChars = Math.max(
      this.startTag.length + this.endTag.length,
      options?.maxCaptureChars ?? DEFAULT_MAX_CAPTURE_CHARS
    );
  }

  /**
   * Feeds a streaming text delta chunk and returns only text guaranteed safe to emit.
   */
  push(chunk: string): string {
    if (!chunk) return "";

    let out = "";
    // Cursor over `chunk` plus a tiny replay string for overlapping false-prefix recovery
    // (avoids per-chunk array allocation and `Array.splice` churn on large HTML/XML streams).
    let replay = "";
    let replayIdx = 0;
    let chunkIdx = 0;
    const maxTailLen = Math.max(this.startTag.length, this.endTag.length);

    while (replayIdx < replay.length || chunkIdx < chunk.length) {
      const ch = replayIdx < replay.length ? replay[replayIdx++] : chunk[chunkIdx++];

      if (this.state === "CAPTURING") {
        if (!this.captureTruncated) {
          if (this.captureBuffer.length < this.maxCaptureChars) {
            this.captureBuffer += ch;
          } else {
            this.captureTruncated = true;
            this.truncated = true;
          }
        }
        this.captureTail = (this.captureTail + ch).slice(-maxTailLen);

        if (this.captureTail.endsWith(this.startTag)) {
          this.nestingDepth++;
        } else if (this.captureTail.endsWith(this.endTag)) {
          if (this.nestingDepth > 0) {
            this.nestingDepth--;
          } else {
            if (!this.captureTruncated) {
              const payload = this.captureBuffer
                .slice(0, this.captureBuffer.length - this.endTag.length)
                .trim();
              this.lastCompleteJson = payload;
            }
            this.hadBlock = true;
            this.captureBuffer = "";
            this.captureTail = "";
            this.captureTruncated = false;
            this.state = "DONE_CAPTURED";
          }
        }
        continue;
      }

      if (this.state === "DONE_CAPTURED") {
        // Swallow whitespace/newlines immediately following an end tag
        if (ch === "\r" || ch === "\n" || ch === " " || ch === "\t") {
          if (ch === "\n") {
            this.atLineStart = true;
            this.lineStartBuffer = "";
          }
          continue;
        }
        // Resume normal parsing without forcing atLineStart = true unless a newline occurred
        this.state = "NORMAL";
        // Fall through to handle `ch` normally
      }

      if (this.state === "MAYBE_START") {
        this.pending += ch;
        if (this.pending === this.startTag) {
          // Full match -> enter CAPTURING without emitting anything
          this.pending = "";
          this.captureBuffer = "";
          this.captureTail = "";
          this.captureTruncated = false;
          this.nestingDepth = 0;
          this.state = "CAPTURING";
        } else if (!this.startTag.startsWith(this.pending)) {
          // False prefix -> emit first char literally and reprocess the suffix through the state machine
          // so overlapping patterns like "<<<<AI_MEMORY>>>" are caught without losing bytes.
          const first = this.pending[0];
          const rest = this.pending.slice(1);
          this.pending = "";
          this.state = "NORMAL";
          out += this.emitLiteralChar(first);
          if (rest.length > 0) {
            replay = replayIdx < replay.length ? rest + replay.slice(replayIdx) : rest;
            replayIdx = 0;
          }
        }
        continue;
      }

      // NORMAL state
      out += this.emitNormalChar(ch);
    }

    if (out) {
      this.cleanChunks.push(out);
    }
    return out;
  }

  private emitLiteralChar(ch: string): string {
    // Track Markdown fenced code blocks (``` or ~~~) at line starts per CommonMark rules
    if (this.atLineStart) {
      if (ch === "\n") {
        this.checkFenceToggle(this.lineStartBuffer);
        this.lineStartBuffer = "";
        this.atLineStart = true;
      } else if (ch === "\r") {
        this.lineStartBuffer += ch;
      } else if (this.lineStartBuffer.length < MAX_FENCE_LINE_BUFFER) {
        if (ch === " " || ch === "\t" || ch === "`" || ch === "~" || this.isFenceLinePrefix()) {
          this.lineStartBuffer += ch;
        } else {
          // Not a fence line prefix -> stop buffering
          this.lineStartBuffer = "";
          this.atLineStart = false;
        }
      } else {
        // Line exceeded max fence prefix buffer -> evaluate opening fence only (cannot be closing fence)
        if (!this.activeFence) {
          this.checkFenceToggle(this.lineStartBuffer);
        }
        this.lineStartBuffer = "";
        this.atLineStart = false;
      }
    } else if (ch === "\n") {
      this.atLineStart = true;
      this.lineStartBuffer = "";
    }

    return ch;
  }

  private emitNormalChar(ch: string): string {
    // When NOT inside a Markdown code fence, check if this char starts `startTag`
    if (!this.activeFence && ch === this.startTag[0]) {
      this.state = "MAYBE_START";
      this.pending = ch;
      this.atLineStart = false;
      this.lineStartBuffer = "";
      return "";
    }

    return this.emitLiteralChar(ch);
  }

  private isFenceLinePrefix(): boolean {
    const trimmed = this.lineStartBuffer.replace(/^[ \t]{0,3}/, "");
    return trimmed.startsWith("```") || trimmed.startsWith("~~~");
  }

  private checkFenceToggle(linePrefix: string): void {
    const withoutCr = linePrefix.replace(/\r$/, "");
    // CommonMark allows at most 3 leading spaces before a fenced code block marker
    const match = withoutCr.match(/^[ \t]{0,3}(`{3,}|~{3,})([\s\S]*)$/);
    if (!match) return;
    const fenceChar = match[1][0] as "`" | "~";
    const fenceLen = match[1].length;
    const rest = match[2] ?? "";

    if (!this.activeFence) {
      // CommonMark: backtick fence info string MUST NOT contain backtick characters
      if (fenceChar === "`" && rest.includes("`")) {
        return;
      }
      this.activeFence = { char: fenceChar, len: fenceLen };
    } else if (
      this.activeFence.char === fenceChar &&
      fenceLen >= this.activeFence.len &&
      /^[ \t]*$/.test(rest)
    ) {
      // CommonMark: closing fence line may only contain optional trailing whitespace
      this.activeFence = null;
    }
  }

  /**
   * Flushes any safe remaining holdback buffer when the stream completes or aborts.
   * Unclosed `CAPTURING` buffers are NEVER emitted.
   */
  finish(): { flushed: string; result: MemoryStreamFilterResult } {
    let flushed = "";

    if (this.state === "MAYBE_START") {
      // Incomplete literal prefix at EOF (e.g. reply genuinely ends with "<")
      flushed = this.pending;
      this.pending = "";
      this.state = "NORMAL";
      if (flushed) {
        this.cleanChunks.push(flushed);
      }
    } else if (this.state === "CAPTURING") {
      // Unclosed memory tag: swallow partial JSON to prevent any leakage!
      this.truncated = true;
      this.hadBlock = true;
      this.captureBuffer = "";
      this.captureTail = "";
      this.captureTruncated = false;
      this.state = "DONE_CAPTURED";
    }

    return {
      flushed,
      result: {
        cleanText: this.cleanChunks.join(""),
        capturedJson: this.lastCompleteJson,
        truncated: this.truncated,
        hadMemoryBlock: this.hadBlock,
      },
    };
  }
}

/**
 * Non-streaming helper that reuses `MemoryStreamFilter` so streaming and non-streaming
 * stripping behavior are guaranteed 100% identical.
 */
export function stripMemoryBlock(
  fullText: string,
  options?: MemoryStreamFilterOptions
): MemoryStreamFilterResult {
  const filter = new MemoryStreamFilter(options);
  filter.push(fullText);
  return filter.finish().result;
}
