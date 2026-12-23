import type { ProviderChunkResponse, Usage } from "../types/provider.js";

export interface SessionStreamFinalResult {
  content: string;
  reasoning?: string;
  usage?: Usage;
}

export interface SessionStreamOptions {
  /** Optional callback invoked when the consumer cancels the stream early (e.g. ReadableStream cancel or HTTP disconnect). */
  onCancel?: () => void;
}

/**
 * SessionStream wraps a provider's chunk stream and provides rich developer ergonomics:
 * - AsyncIterable for `for await (const chunk of stream)`
 * - Promise helpers: `.text()`, `.reasoning()`, `.finalResult()`
 * - Callbacks: `.onText()`, `.onReasoning()`, `.onFinish()`
 * - Response piping: `.toReadableStream()`, `.pipeToResponse()`
 */
export class SessionStream implements AsyncIterable<ProviderChunkResponse> {
  private readonly source: AsyncIterable<ProviderChunkResponse>;
  private readonly onCancel?: () => void;
  private textBuffer = "";
  private reasoningBuffer = "";
  private finalUsage?: Usage;
  private isConsumed = false;
  private isSettled = false;
  private readonly textListeners: Array<(delta: string) => void> = [];
  private readonly reasoningListeners: Array<(reasoning: string) => void> = [];
  private readonly finishListeners: Array<(result: SessionStreamFinalResult) => void> = [];

  private completionPromise: Promise<SessionStreamFinalResult>;
  private resolveCompletion!: (res: SessionStreamFinalResult) => void;
  private rejectCompletion!: (err: unknown) => void;

  constructor(source: AsyncIterable<ProviderChunkResponse>, options?: SessionStreamOptions) {
    this.source = source;
    this.onCancel = options?.onCancel;
    this.completionPromise = new Promise((resolve, reject) => {
      this.resolveCompletion = resolve;
      this.rejectCompletion = reject;
    });
    // Prevent UnhandledPromiseRejection when consumers iterate via `for await` and handle errors directly
    this.completionPromise.catch(() => {});
  }

  /**
   * Listen for text content deltas.
   */
  onText(listener: (delta: string) => void): this {
    this.textListeners.push(listener);
    return this;
  }

  /**
   * Listen for reasoning / thinking deltas (e.g. DeepSeek-R1 / thinking models).
   */
  onReasoning(listener: (reasoning: string) => void): this {
    this.reasoningListeners.push(listener);
    return this;
  }

  /**
   * Listen for stream completion with final assembled content, reasoning, and usage.
   */
  onFinish(listener: (result: SessionStreamFinalResult) => void): this {
    this.finishListeners.push(listener);
    return this;
  }

  /**
   * Standard AsyncIterable implementation. Allows iterating chunks while triggering listeners.
   */
  async *[Symbol.asyncIterator](): AsyncIterator<ProviderChunkResponse> {
    if (this.isConsumed) {
      throw new Error("SessionStream has already been consumed");
    }
    this.isConsumed = true;

    try {
      for await (const chunk of this.source) {
        if (chunk.reasoning) {
          this.reasoningBuffer += chunk.reasoning;
          for (const listener of this.reasoningListeners) {
            listener(chunk.reasoning);
          }
        }

        if (chunk.delta) {
          this.textBuffer += chunk.delta;
          for (const listener of this.textListeners) {
            listener(chunk.delta);
          }
        }

        if (chunk.usage) {
          this.finalUsage = chunk.usage;
        }

        yield chunk;
      }

      const result: SessionStreamFinalResult = {
        content: this.textBuffer,
        reasoning: this.reasoningBuffer.length > 0 ? this.reasoningBuffer : undefined,
        usage: this.finalUsage,
      };

      for (const listener of this.finishListeners) {
        try {
          listener(result);
        } catch {
          // Isolate finish listener errors so an already-persisted stream never rejects
        }
      }
      this.isSettled = true;
      this.resolveCompletion(result);
    } catch (err) {
      this.isSettled = true;
      this.rejectCompletion(err);
      throw err;
    } finally {
      // Ensure `.text()` / `.finalResult()` never hang if consumer exits early via `break` / `return`
      if (!this.isSettled) {
        this.isSettled = true;
        this.resolveCompletion({
          content: this.textBuffer,
          reasoning: this.reasoningBuffer.length > 0 ? this.reasoningBuffer : undefined,
          usage: this.finalUsage,
        });
      }
    }
  }

  private async consumeIfNeeded(): Promise<SessionStreamFinalResult> {
    if (!this.isConsumed) {
      // Background consume the iterator if not manually iterated
      for await (const _ of this) {
        // consumed by [Symbol.asyncIterator]
      }
    }
    return this.completionPromise;
  }

  /**
   * Await the complete assembled text from the assistant.
   */
  async text(): Promise<string> {
    const result = await this.consumeIfNeeded();
    return result.content;
  }

  /**
   * Await the complete assembled reasoning / thinking process (DeepSeek-R1, etc).
   */
  async reasoning(): Promise<string> {
    const result = await this.consumeIfNeeded();
    return result.reasoning ?? "";
  }

  /**
   * Await the final assembled result with content, reasoning, and usage.
   */
  async finalResult(): Promise<SessionStreamFinalResult> {
    return this.consumeIfNeeded();
  }

  /**
   * Convert the stream to a Web standard ReadableStream<Uint8Array>.
   * Format can be 'text' (raw UTF-8 content) or 'sse' (Server-Sent Events: `data: ...\n\n`).
   */
  toReadableStream(format: "text" | "sse" = "text"): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    const iterator = this[Symbol.asyncIterator]();
    const onCancel = this.onCancel;
    let cancelled = false;

    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (cancelled) return;
        try {
          while (!cancelled) {
            const { value, done } = await iterator.next();
            if (cancelled) return;
            if (done) {
              if (format === "sse") {
                controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              }
              controller.close();
              return;
            }

            if (format === "text") {
              if (value.delta) {
                controller.enqueue(encoder.encode(value.delta));
                return;
              }
              // Keep pulling until a non-empty text delta or stream completion arrives
              continue;
            }

            const payload = JSON.stringify({
              delta: value.delta,
              reasoning: value.reasoning,
              done: value.done,
              usage: value.usage,
            });
            controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
            return;
          }
        } catch (err) {
          if (!cancelled) {
            controller.error(err);
          }
        }
      },
      async cancel() {
        cancelled = true;
        try {
          onCancel?.();
        } catch {
          // ignore cancel hook errors
        }
        // Kick off iterator cleanup without deadlocking on an in-flight pull
        const ret = iterator.return?.();
        if (ret) {
          ret.catch(() => {});
        }
      },
    });
  }

  /**
   * Pipe this stream directly to an Express, Fastify, or standard Node.js HTTP ServerResponse.
   */
  async pipeToResponse(
    res: {
      headersSent?: boolean;
      setHeader?: (name: string, value: string) => void;
      write: (chunk: string) => unknown;
      end: () => unknown;
      on?: (event: string, listener: () => void) => void;
      off?: (event: string, listener: () => void) => void;
      once?: (event: string, listener: () => void) => void;
      removeListener?: (event: string, listener: () => void) => void;
      destroyed?: boolean;
      writableEnded?: boolean;
    },
    options: { format?: "text" | "sse" } = {}
  ): Promise<void> {
    const format = options.format ?? "text";
    if (typeof res.setHeader === "function" && !res.headersSent) {
      if (format === "sse") {
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
      } else {
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
      }
    }

    let clientClosed = false;
    const onClose = () => {
      if (!res.writableEnded) {
        clientClosed = true;
        try {
          this.onCancel?.();
        } catch {
          // ignore cancel hook errors
        }
      }
    };

    if (typeof res.on === "function") {
      res.on("close", onClose);
    }

    const writeChunk = async (data: string): Promise<boolean> => {
      if (clientClosed || res.writableEnded || res.destroyed) return false;
      const ok = res.write(data);
      if (ok === false && typeof res.once === "function" && !clientClosed && !res.destroyed) {
        await new Promise<void>((resolve) => {
          const done = () => {
            res.off?.("drain", done);
            res.off?.("close", done);
            res.off?.("error", done);
            res.removeListener?.("drain", done);
            res.removeListener?.("close", done);
            res.removeListener?.("error", done);
            resolve();
          };
          res.once?.("drain", done);
          res.once?.("close", done);
          res.once?.("error", done);
        });
      }
      return !clientClosed && !res.writableEnded && !res.destroyed;
    };

    try {
      for await (const chunk of this) {
        if (clientClosed || res.writableEnded || res.destroyed) {
          break;
        }
        if (format === "text") {
          if (chunk.delta) {
            const keepGoing = await writeChunk(chunk.delta);
            if (!keepGoing) break;
          }
        } else if (format === "sse") {
          const payload = JSON.stringify({
            delta: chunk.delta,
            reasoning: chunk.reasoning,
            done: chunk.done,
            usage: chunk.usage,
          });
          const keepGoing = await writeChunk(`data: ${payload}\n\n`);
          if (!keepGoing) break;
        }
      }
      if (format === "sse" && !clientClosed && !res.writableEnded && !res.destroyed) {
        await writeChunk("data: [DONE]\n\n");
      }
    } finally {
      if (typeof res.off === "function") {
        res.off("close", onClose);
      } else if (typeof res.removeListener === "function") {
        res.removeListener("close", onClose);
      }
      if (typeof res.end === "function" && !res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  }
}
