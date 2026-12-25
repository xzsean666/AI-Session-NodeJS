import { describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "../../src/index.js";
import {
  createProviderOutputFilter,
  stripProviderOutputMarkers,
} from "../../src/provider/provider-output-filter.js";

function streamInChunks(text: string, chunkSize: number): string {
  const filter = createProviderOutputFilter();
  let out = "";
  for (let i = 0; i < text.length; i += chunkSize) {
    out += filter.push(text.slice(i, i + chunkSize));
  }
  out += filter.finish();
  return out;
}

describe("ProviderOutputFilter & stripProviderOutputMarkers", () => {
  it("strips OpenAI PUA citation blocks in non-stream and chunked streaming modes", () => {
    const sample =
      "一蘭涩谷店**每周七天、24小时营业**。\uE200cite\uE202turn0search0\uE201 详情见官网。";
    expect(stripProviderOutputMarkers(sample)).toBe(
      "一蘭涩谷店**每周七天、24小时营业**。 详情见官网。"
    );

    for (const size of [1, 2, 3, 5, 11]) {
      expect(streamInChunks(sample, size)).toBe(
        "一蘭涩谷店**每周七天、24小时营业**。 详情见官网。"
      );
    }
  });

  it("strips multiple PUA marker variants (entity, filecite, memcite, navlist, url) and stray controls", () => {
    const sample =
      "A\uE200entity\uE202[\"restaurant\",\"Ichiran\"]\uE201" +
      "B\uE200filecite\uE202turn1file0\uE201" +
      "C\uE200cite\uE202turn0search0\uE202turn0search1\uE201" +
      "D\uE202E\uE201F\uE203G";
    expect(stripProviderOutputMarkers(sample)).toBe("ABCDEFG");
    expect(streamInChunks(sample, 1)).toBe("ABCDEFG");
  });

  it("handles malformed unclosed and nested PUA markers without losing following paragraphs", () => {
    // Truncated at EOF
    expect(stripProviderOutputMarkers("营业。\uE200cite\uE202turn0search0")).toBe("营业。");
    // Unclosed followed by paragraph break
    expect(
      stripProviderOutputMarkers("营业。\uE200cite\uE202turn0search0\n\n第二段内容。")
    ).toBe("营业。\n\n第二段内容。");
    // Nested open delimiter followed by close
    expect(
      stripProviderOutputMarkers("前\uE200cite\uE200cite\uE202turn0search0\uE201后")
    ).toBe("前后");
    // Unclosed huge unknown payload degrades gracefully and strips PUA chars
    const longUnknown = "hello " + "x".repeat(2100);
    expect(stripProviderOutputMarkers(`A\uE200${longUnknown}`)).toBe(`A${longUnknown}`);
    expect(stripProviderOutputMarkers(`A\uE200cite\uE202${"x".repeat(2100)}\nB`)).toBe("A\nB");
  });

  it("strips legacy bracket citations while preserving normal CJK brackets and dates", () => {
    const sample =
      "【营业时间】每天24小时【4:0†source】。【2026年】更新【12†menu.pdf】。【123】";
    expect(stripProviderOutputMarkers(sample)).toBe(
      "【营业时间】每天24小时。【2026年】更新。【123】"
    );
    expect(streamInChunks(sample, 1)).toBe(
      "【营业时间】每天24小时。【2026年】更新。【123】"
    );
    // Partial bracket at EOF is flushed untouched
    expect(streamInChunks("价格【12", 1)).toBe("价格【12");
    expect(streamInChunks("价格【12:3†src", 2)).toBe("价格【12:3†src");
  });

  it("sanitizes OpenAI Responses API output in both non-stream and stream paths", async () => {
    const responsesNonStream = new OpenAICompatibleProvider({
      protocol: "openai",
      apiMode: "responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-test",
      fetch: async () =>
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: "24小时营业。\uE200cite\uE202turn0search0\uE201",
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
    });

    const nonStreamRes = await responsesNonStream.chat({
      messages: [{ role: "user", content: "营业时间？" }],
    });
    expect(nonStreamRes.content).toBe("24小时营业。");

    const sse =
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"24小时"}\n\n' +
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"营业。\\uE200ci"}\n\n' +
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"te\\uE202turn0search0\\uE201"}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';

    const responsesStream = new OpenAICompatibleProvider({
      protocol: "openai",
      apiMode: "responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-test",
      fetch: async () =>
        new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    });

    let streamed = "";
    for await (const chunk of await responsesStream.chatStream({
      messages: [{ role: "user", content: "营业时间？" }],
    })) {
      streamed += chunk.delta;
    }
    expect(streamed).toBe("24小时营业。");
  });

  it("sanitizes OpenAI chat-completions output in both non-stream and stream paths", async () => {
    const chatNonStream = new OpenAICompatibleProvider({
      protocol: "openai",
      apiMode: "chat-completions",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-test",
      fetch: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "结果如下\uE200cite\uE202turn0search1\uE201【2:0†source】。",
                },
                finish_reason: "stop",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
    });

    const res = await chatNonStream.chat({
      messages: [{ role: "user", content: "test" }],
    });
    expect(res.content).toBe("结果如下。");

    const sse =
      'data: {"choices":[{"delta":{"content":"结果\\uE200cite"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"\\uE202turn0search1\\uE201。"}}]}\n\n' +
      'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}\n\n' +
      "data: [DONE]\n\n";

    const chatStream = new OpenAICompatibleProvider({
      protocol: "openai",
      apiMode: "chat-completions",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-test",
      fetch: async () =>
        new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    });

    let streamed = "";
    let sawUsage = false;
    for await (const chunk of await chatStream.chatStream({
      messages: [{ role: "user", content: "test" }],
    })) {
      streamed += chunk.delta;
      if (chunk.usage?.totalTokens === 3) sawUsage = true;
    }
    expect(streamed).toBe("结果。");
    expect(sawUsage).toBe(true);
  });
});
