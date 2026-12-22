import {
  DEFAULT_MEMORY_END_TAG,
  DEFAULT_MEMORY_START_TAG,
  type MemoryBoundaryTags,
} from "../types/memory.js";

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

  private state: FilterState = "NORMAL";
  private pending = "";
  private captureBuffer = "";
  private nestingDepth = 0;
  private lastCompleteJson: string | null = null;
  private cleanChunks: string[] = [];
  private hadBlock = false;
  private truncated = false;

  // Line & Markdown fence tracking
  private atLineStart = true;
  private lineStartBuffer = "";
  private activeFence: { char: "`" | "~"; len: number } | null = null;

  constructor(options?: MemoryBoundaryTags) {
    const tags = resolveBoundaryTags(options);
    this.startTag = tags.startTag;
    this.endTag = tags.endTag;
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

    while (replayIdx < replay.length || chunkIdx < chunk.length) {
      const ch = replayIdx < replay.length ? replay[replayIdx++] : chunk[chunkIdx++];

      if (this.state === "CAPTURING") {
        this.captureBuffer += ch;
        if (this.captureBuffer.endsWith(this.startTag)) {
          this.nestingDepth++;
        } else if (this.captureBuffer.endsWith(this.endTag)) {
          if (this.nestingDepth > 0) {
            this.nestingDepth--;
          } else {
            const payload = this.captureBuffer.slice(0, this.captureBuffer.length - this.endTag.length).trim();
            this.lastCompleteJson = payload;
            this.hadBlock = true;
            this.captureBuffer = "";
            this.state = "DONE_CAPTURED";
          }
        }
        continue;
      }

      if (this.state === "DONE_CAPTURED") {
        // Swallow whitespace/newlines immediately following an end tag
        if (ch === "\r" || ch === "\n" || ch === " " || ch === "\t") {
          continue;
        }
        // Resume normal parsing (supports trailing text or another memory block)
        this.state = "NORMAL";
        this.atLineStart = true;
        this.lineStartBuffer = "";
        // Fall through to handle `ch` normally
      }

      if (this.state === "MAYBE_START") {
        this.pending += ch;
        if (this.pending === this.startTag) {
          // Full match -> enter CAPTURING without emitting anything
          this.pending = "";
          this.captureBuffer = "";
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
    // Track Markdown fenced code blocks (``` or ~~~) at line starts
    if (this.atLineStart) {
      if (ch === "\n") {
        this.checkFenceToggle(this.lineStartBuffer);
        this.lineStartBuffer = "";
        this.atLineStart = true;
      } else if (ch === "\r") {
        this.lineStartBuffer += ch;
      } else if (
        this.lineStartBuffer.length < 16 &&
        (ch === " " || ch === "\t" || ch === "`" || ch === "~" || this.isFenceLinePrefix())
      ) {
        this.lineStartBuffer += ch;
      } else {
        this.checkFenceToggle(this.lineStartBuffer);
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
    const trimmed = this.lineStartBuffer.replace(/^[ \t]+/, "");
    return trimmed.startsWith("```") || trimmed.startsWith("~~~");
  }

  private checkFenceToggle(linePrefix: string): void {
    const trimmed = linePrefix.replace(/\r$/, "").replace(/^[ \t]{0,3}/, "");
    const match = trimmed.match(/^(`{3,}|~{3,})/);
    if (!match) return;
    const fenceChar = match[1][0] as "`" | "~";
    const fenceLen = match[1].length;

    if (!this.activeFence) {
      this.activeFence = { char: fenceChar, len: fenceLen };
    } else if (this.activeFence.char === fenceChar && fenceLen >= this.activeFence.len) {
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
  options?: MemoryBoundaryTags
): MemoryStreamFilterResult {
  const filter = new MemoryStreamFilter(options);
  filter.push(fullText);
  return filter.finish().result;
}
