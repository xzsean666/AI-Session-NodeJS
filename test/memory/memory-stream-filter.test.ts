import { describe, it, expect } from "vitest";
import { MemoryStreamFilter, stripMemoryBlock } from "../../src/memory/memory-stream-filter.js";
import { DEFAULT_MEMORY_END_TAG, DEFAULT_MEMORY_START_TAG } from "../../src/types/memory.js";

function createSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function splitRandomChunks(text: string, rng: () => number, maxChunk: number = 8): string[] {
  const chunks: string[] = [];
  let i = 0;
  while (i < text.length) {
    const size = 1 + Math.floor(rng() * maxChunk);
    chunks.push(text.slice(i, i + size));
    i += size;
  }
  return chunks;
}

describe("MemoryStreamFilter", () => {
  it("strips a complete block with 1-character chunk splits and preserves exact visible text", () => {
    const body = "你好，我已经为你记下了这个偏好！";
    const json = '{"skip":false,"summary":"用户偏好深色模式","keywords":["深色模式"],"kind":"preference","importance":0.8}';
    const full = `${body}${DEFAULT_MEMORY_START_TAG}${json}${DEFAULT_MEMORY_END_TAG}\n`;

    const filter = new MemoryStreamFilter();
    let streamed = "";
    for (const ch of full) {
      streamed += filter.push(ch);
    }
    const { flushed, result } = filter.finish();
    streamed += flushed;

    expect(streamed).toBe(body);
    expect(result.cleanText).toBe(body);
    expect(result.capturedJson).toBe(json);
    expect(result.truncated).toBe(false);
    expect(result.hadMemoryBlock).toBe(true);
    expect(streamed).not.toContain(DEFAULT_MEMORY_START_TAG);
    expect(streamed).not.toContain("深色模式");
  });

  it("handles false prefixes and overlapping angle brackets without dropping bytes", () => {
    const body = "Compare a < b, <<shift>>, <<<other>>>, and <<<<";
    const json = '{"skip":false,"summary":"test","keywords":["test"],"kind":"fact","importance":0.5}';
    const full = `${body}${DEFAULT_MEMORY_START_TAG}${json}${DEFAULT_MEMORY_END_TAG}`;

    const filter = new MemoryStreamFilter();
    let out = "";
    for (const ch of full) {
      out += filter.push(ch);
    }
    const { flushed, result } = filter.finish();
    out += flushed;

    expect(out).toBe(body);
    expect(result.capturedJson).toBe(json);
  });

  it("preserves literal boundary tags inside Markdown code fences", () => {
    const full = [
      "Here is an example:",
      "```text",
      `${DEFAULT_MEMORY_START_TAG}{"example":true}${DEFAULT_MEMORY_END_TAG}`,
      "```",
      "Real answer.",
      `${DEFAULT_MEMORY_START_TAG}{"skip":true}${DEFAULT_MEMORY_END_TAG}`,
    ].join("\n");

    const res = stripMemoryBlock(full);
    expect(res.cleanText).toContain('{"example":true}');
    expect(res.cleanText).toContain("Real answer.");
    expect(res.cleanText).not.toContain('{"skip":true}');
    expect(res.capturedJson).toBe('{"skip":true}');
  });

  it("never leaks unclosed memory blocks at EOF/abort and marks truncated", () => {
    const body = "Sure, I can help with that.";
    const partial = `${body}${DEFAULT_MEMORY_START_TAG}{"skip":false,"summary":"secret half`;

    const filter = new MemoryStreamFilter();
    let out = "";
    for (const ch of partial) {
      out += filter.push(ch);
    }
    const { flushed, result } = filter.finish();
    out += flushed;

    expect(out).toBe(body);
    expect(out).not.toContain("secret half");
    expect(out).not.toContain(DEFAULT_MEMORY_START_TAG);
    expect(result.truncated).toBe(true);
    expect(result.capturedJson).toBeNull();
  });

  it("flushes trailing literal angle brackets safely at EOF", () => {
    const res = stripMemoryBlock("Value is x <");
    expect(res.cleanText).toBe("Value is x <");
    expect(res.truncated).toBe(false);
    expect(res.hadMemoryBlock).toBe(false);
  });

  it("captures the last complete block when multiple blocks appear", () => {
    const full =
      `Start.` +
      `${DEFAULT_MEMORY_START_TAG}{"skip":true}${DEFAULT_MEMORY_END_TAG}\n` +
      `Middle.` +
      `${DEFAULT_MEMORY_START_TAG}{"skip":false,"summary":"final","keywords":["final"],"kind":"fact","importance":0.7}${DEFAULT_MEMORY_END_TAG}`;
    const res = stripMemoryBlock(full);
    expect(res.cleanText).toBe("Start.Middle.");
    expect(res.capturedJson).toContain('"final"');
  });

  it("passes custom nonce tags", () => {
    const res = stripMemoryBlock(
      `Answer.<<<AI_MEMORY>>>:n42{"skip":false,"summary":"ok"}<<<END_AI_MEMORY>>>:n42`,
      { nonce: "n42" }
    );
    expect(res.cleanText).toBe("Answer.");
    expect(res.capturedJson).toBe('{"skip":false,"summary":"ok"}');
  });

  it("handles tilde fences, nested 4-backtick fences, trailing text, overlapping prefixes, emoji splits, and EOF holdback", () => {
    // Tilde fence protects literal tags
    const tilde = [
      "~~~json",
      `${DEFAULT_MEMORY_START_TAG}{"doc":true}${DEFAULT_MEMORY_END_TAG}`,
      "~~~",
      "Visible",
      `${DEFAULT_MEMORY_START_TAG}{"skip":true}${DEFAULT_MEMORY_END_TAG}`,
    ].join("\n");
    const tildeRes = stripMemoryBlock(tilde);
    expect(tildeRes.cleanText).toContain('{"doc":true}');
    expect(tildeRes.cleanText).not.toContain('{"skip":true}');
    expect(tildeRes.capturedJson).toBe('{"skip":true}');

    // 4-backtick fence containing 3-backtick fence keeps protection active until 4 backticks close it
    const nestedFence = [
      "````md",
      "```",
      `${DEFAULT_MEMORY_START_TAG}{"inside":1}${DEFAULT_MEMORY_END_TAG}`,
      "```",
      "still inside",
      "````",
      `after${DEFAULT_MEMORY_START_TAG}{"real":2}${DEFAULT_MEMORY_END_TAG}`,
    ].join("\n");
    const nestedRes = stripMemoryBlock(nestedFence);
    expect(nestedRes.cleanText).toContain('{"inside":1}');
    expect(nestedRes.cleanText).not.toContain('{"real":2}');
    expect(nestedRes.capturedJson).toBe('{"real":2}');

    // Trailing visible text after end tag (following whitespace swallowed)
    const trailing = stripMemoryBlock(
      `A ${DEFAULT_MEMORY_START_TAG}{"skip":true}${DEFAULT_MEMORY_END_TAG}   \n\tB`
    );
    expect(trailing.cleanText).toBe("A B");
    expect(trailing.capturedJson).toBe('{"skip":true}');

    // Overlapping partial prefix immediately before real start tag
    const overlap = `<<<AI_${DEFAULT_MEMORY_START_TAG}{"ok":1}${DEFAULT_MEMORY_END_TAG}`;
    const overlapRes = stripMemoryBlock(overlap);
    expect(overlapRes.cleanText).toBe("<<<AI_");
    expect(overlapRes.capturedJson).toBe('{"ok":1}');

    // EOF inside MAYBE_START flushes verbatim
    expect(stripMemoryBlock("check <<<AI_").cleanText).toBe("check <<<AI_");
    expect(stripMemoryBlock("").cleanText).toBe("");

    // Custom start/end tags & whitespace-only nonce ignored
    const custom = stripMemoryBlock("Hi[[M]]{\"x\":1}[[/M]]", {
      startTag: "[[M]]",
      endTag: "[[/M]]",
      nonce: "   ",
    });
    expect(custom.cleanText).toBe("Hi");
    expect(custom.capturedJson).toBe('{"x":1}');

    // Multi-byte emoji (UTF-16 surrogate pair) split 1 code-unit at a time
    const emojiBody = "OK 🚀🎉 测试 👨‍👩‍👧‍👦";
    const emojiFilter = new MemoryStreamFilter();
    let emojiOut = "";
    emojiOut += emojiFilter.push("");
    for (let i = 0; i < emojiBody.length; i++) {
      emojiOut += emojiFilter.push(emojiBody[i]);
    }
    emojiOut += emojiFilter.push(`${DEFAULT_MEMORY_START_TAG}{"skip":true}${DEFAULT_MEMORY_END_TAG}`);
    const emojiEnd = emojiFilter.finish();
    emojiOut += emojiEnd.flushed;
    expect(emojiOut).toBe(emojiBody);
    expect(emojiEnd.result.capturedJson).toBe('{"skip":true}');

    // Balanced nested markers inside a block stay captured cleanly without leaking
    const balanced = `Safe${DEFAULT_MEMORY_START_TAG}{"s":"${DEFAULT_MEMORY_START_TAG}x${DEFAULT_MEMORY_END_TAG}"}${DEFAULT_MEMORY_END_TAG}`;
    const balancedRes = stripMemoryBlock(balanced);
    expect(balancedRes.cleanText).toBe("Safe");
    expect(balancedRes.truncated).toBe(false);
    expect(balancedRes.hadMemoryBlock).toBe(true);
  });

  it("achieves 0% leakage and 100% body fidelity across 1,000+ randomized chunk-split fuzz cases", () => {
    const rng = createSeededRng(20261222);
    const bodies = [
      "你好世界，这里有中文和 emoji 🚀。",
      "a < b && c << 1 && <<<not_a_tag>>> && done",
      "Line 1\n```md\n<<<AI_MEMORY>>>{\"doc\":1}<<<END_AI_MEMORY>>>\n```\nLine 2",
      "Prefix <<<<",
      "Multiple lines\nwith punctuation!?\n12345",
      "",
    ];
    const payloads = [
      '{"skip":false,"summary":"secret_payload_alpha_999","keywords":["alpha"],"kind":"fact","importance":0.8}',
      '{"skip":true}',
      '{"skip":false,"summary":"中文秘密记忆内容_888","keywords":["退款"],"kind":"rule","importance":0.9}',
    ];

    for (let i = 0; i < 1200; i++) {
      const body = bodies[Math.floor(rng() * bodies.length)];
      const payload = payloads[Math.floor(rng() * payloads.length)];
      const unclosed = i % 10 === 0;
      const full = unclosed
        ? `${body}${DEFAULT_MEMORY_START_TAG}${payload.slice(0, Math.max(5, Math.floor(rng() * payload.length)))}`
        : `${body}${DEFAULT_MEMORY_START_TAG}${payload}${DEFAULT_MEMORY_END_TAG}${i % 3 === 0 ? "\n" : ""}`;

      const maxChunk = i % 4 === 0 ? 1 : i % 4 === 1 ? 2 : 12;
      const chunks = splitRandomChunks(full, rng, maxChunk);

      const filter = new MemoryStreamFilter();
      let streamed = "";
      for (const ch of chunks) {
        streamed += filter.push(ch);
      }
      const { flushed, result } = filter.finish();
      streamed += flushed;

      expect(streamed).toBe(body);
      expect(result.cleanText).toBe(body);
      expect(streamed).not.toContain("secret_payload_alpha_999");
      expect(streamed).not.toContain("中文秘密记忆内容_888");
      if (unclosed) {
        expect(result.truncated).toBe(true);
        expect(result.capturedJson).toBeNull();
      } else {
        expect(result.truncated).toBe(false);
        expect(result.capturedJson).toBe(payload);
      }
    }
  });
});
