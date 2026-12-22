import { describe, it, expect } from "vitest";
import {
  AIClient,
  OpenAICompatibleProvider,
  AnthropicProvider,
  GeminiProvider,
  ResponseCache,
  resolveReasoningSetting,
} from "../../src/index.js";

describe("Reasoning / Thinking Mode Control", () => {
  it("normalizes all ReasoningSetting variants cleanly", () => {
    expect(resolveReasoningSetting(undefined)).toBeUndefined();
    expect(resolveReasoningSetting(false)).toEqual({ enabled: false, effort: "none", budgetTokens: 0 });
    expect(resolveReasoningSetting("none")).toEqual({ enabled: false, effort: "none", budgetTokens: 0 });
    expect(resolveReasoningSetting(true)).toEqual({ enabled: true });
    expect(resolveReasoningSetting("high")).toEqual({ enabled: true, effort: "high" });
    expect(resolveReasoningSetting({ enabled: true, budgetTokens: 4096 })).toEqual({
      enabled: true,
      effort: undefined,
      budgetTokens: 4096,
    });
    expect(resolveReasoningSetting({ enabled: false })).toEqual({
      enabled: false,
      effort: "none",
      budgetTokens: 0,
    });
  });

  it("supports client default, session default, and per-call overrides on OpenAICompatibleProvider", async () => {
    const payloads: any[] = [];
    const fakeFetch: typeof fetch = async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "OK",
                reasoning_content: "internal chain of thought",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const client = new AIClient({
      provider: {
        protocol: "openai",
        baseUrl: "https://api.example.com/v1",
        apiKey: "test-key",
        model: "test-model",
        fetch: fakeFetch,
      },
      dbPath: ":memory:",
      reasoning: false,
    });

    // Inherits client default (reasoning: false)
    const sDefault = client.session({ userId: "u1", sessionId: "s1" });
    const r1 = await sDefault.chat("hi");
    expect(payloads[0].reasoning_effort).toBe("none");
    expect(r1.reasoning).toBeUndefined();

    // Per-turn override to enable reasoning
    const r2 = await sDefault.chat("solve hard math", { reasoning: true });
    expect(payloads[1].reasoning_effort).toBe("medium");
    expect(r2.reasoning).toBe("internal chain of thought");

    // Per-session override (default ON with high effort)
    const sOn = client.session({ userId: "u1", sessionId: "s2", reasoning: "high" });
    await sOn.chat("analyze");
    expect(payloads[2].reasoning_effort).toBe("high");

    // Per-turn override back OFF inside reasoning-enabled session
    await sOn.chat("quick reply", { reasoning: false });
    expect(payloads[3].reasoning_effort).toBe("none");

    await client.closeAsync();
  });

  it("maps reasoning to Anthropic thinking and Gemini thinkingConfig", async () => {
    let anthPayload: any;
    const anth = new AnthropicProvider({
      protocol: "anthropic",
      baseUrl: "https://api.anthropic.com",
      apiKey: "k",
      model: "claude",
      fetch: async (_u, init) => {
        anthPayload = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            content: [
              { type: "thinking", thinking: "hmm" },
              { type: "text", text: "done" },
            ],
          }),
          { status: 200 }
        );
      },
    });
    const arOff = await anth.chat({ messages: [{ role: "user", content: "q" }], reasoning: false });
    expect(anthPayload.thinking).toEqual({ type: "disabled" });
    expect(arOff.reasoning).toBeUndefined();

    const arOn = await anth.chat({
      messages: [{ role: "user", content: "q" }],
      reasoning: { enabled: true, budgetTokens: 3000 },
    });
    expect(anthPayload.thinking).toEqual({ type: "enabled", budget_tokens: 3000 });
    expect(arOn.reasoning).toBe("hmm");

    let gemPayload: any;
    const gem = new GeminiProvider({
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "k",
      model: "gemini-2.5-flash",
      fetch: async (_u, init) => {
        gemPayload = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "thought text", thought: true },
                    { text: "final answer" },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      },
    });
    const grOff = await gem.chat({ messages: [{ role: "user", content: "q" }], reasoning: false });
    expect(gemPayload.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(grOff.content).toBe("final answer");
    expect(grOff.reasoning).toBeUndefined();

    const grOn = await gem.chat({ messages: [{ role: "user", content: "q" }], reasoning: "low" });
    expect(gemPayload.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 1024 });
    expect(grOn.content).toBe("final answer");
    expect(grOn.reasoning).toBe("thought text");
  });

  it("includes reasoning setting in ResponseCache keys so on/off never collide", () => {
    const cache = new ResponseCache();
    const kOff = cache.generateKey({ messages: [{ role: "user", content: "hi" }], reasoning: false }, "openai");
    const kOn = cache.generateKey({ messages: [{ role: "user", content: "hi" }], reasoning: true }, "openai");
    expect(kOff).not.toBe(kOn);
  });

  it("suppresses reasoning deltas in OpenAI stream when reasoning: false", async () => {
    const sse =
      'data: {"choices":[{"delta":{"reasoning_content":"secret think"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"visible"}}]}\n\n' +
      "data: [DONE]\n\n";
    const provider = new OpenAICompatibleProvider({
      protocol: "openai",
      baseUrl: "https://api.example.com/v1",
      apiKey: "k",
      model: "m",
      reasoning: false,
      fetch: async () =>
        new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    });

    const out: string[] = [];
    const thoughts: string[] = [];
    for await (const ch of await provider.chatStream({ messages: [{ role: "user", content: "hi" }] })) {
      if (ch.delta) out.push(ch.delta);
      if (ch.reasoning) thoughts.push(ch.reasoning);
    }
    expect(out.join("")).toBe("visible");
    expect(thoughts).toHaveLength(0);
  });

  it("covers object-form resolveReasoningSetting variants, empty content no-leak, customOptions precedence, and Anthropic/Gemini streaming suppression", async () => {
    expect(resolveReasoningSetting({ effort: "none" })).toEqual({
      enabled: false,
      effort: "none",
      budgetTokens: 0,
    });
    expect(resolveReasoningSetting({ budgetTokens: 0 })).toEqual({
      enabled: false,
      effort: "none",
      budgetTokens: 0,
    });
    expect(resolveReasoningSetting({ enabled: false, effort: "high" })).toEqual({
      enabled: false,
      effort: "none",
      budgetTokens: 0,
    });
    expect(resolveReasoningSetting({})).toEqual({
      enabled: true,
      effort: undefined,
      budgetTokens: undefined,
    });

    // OpenAI: reasoning: false never leaks reasoning_content into content when content is empty,
    // and respects explicit customOptions.reasoning_effort without overwriting
    let seenPayload: any;
    const oai = new OpenAICompatibleProvider({
      protocol: "openai",
      baseUrl: "https://api.example.com/v1",
      apiKey: "k",
      model: "m",
      reasoning: false,
      fetch: async (_u, init) => {
        seenPayload = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  reasoning_content: "should not leak",
                },
              },
            ],
          }),
          { status: 200 }
        );
      },
    });
    const oaiRes = await oai.chat({
      messages: [{ role: "user", content: "hi" }],
      customOptions: { reasoning_effort: "low" },
    });
    expect(seenPayload.reasoning_effort).toBe("low");
    expect(oaiRes.content).toBe("");
    expect(oaiRes.reasoning).toBeUndefined();

    // Anthropic streaming suppresses thinking deltas when reasoning: false
    const anthSse =
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hidden"}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"visible"}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    let anthStreamPayload: any;
    const anth = new AnthropicProvider({
      protocol: "anthropic",
      baseUrl: "https://api.anthropic.com",
      apiKey: "k",
      model: "claude",
      fetch: async (_u, init) => {
        anthStreamPayload = JSON.parse(String(init?.body));
        return new Response(anthSse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      },
    });
    let anthText = "";
    let anthThoughts = "";
    for await (const ch of await anth.chatStream({
      messages: [{ role: "user", content: "hi" }],
      reasoning: false,
    })) {
      anthText += ch.delta;
      anthThoughts += ch.reasoning ?? "";
    }
    expect(anthStreamPayload.thinking).toEqual({ type: "disabled" });
    expect(anthText).toBe("visible");
    expect(anthThoughts).toBe("");

    // Gemini streaming suppresses thought parts when reasoning: false, and omits thinkingConfig for bare reasoning: true
    const gemSse =
      'data: {"candidates":[{"content":{"parts":[{"text":"hidden","thought":true},{"text":"gem"}]}}]}\n\n';
    const gemPayloads: any[] = [];
    const gem = new GeminiProvider({
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "k",
      model: "gemini-2.5-flash",
      fetch: async (_u, init) => {
        gemPayloads.push(JSON.parse(String(init?.body)));
        return new Response(gemSse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      },
    });
    let gemText = "";
    let gemThoughts = "";
    for await (const ch of await gem.chatStream({
      messages: [{ role: "user", content: "hi" }],
      reasoning: false,
    })) {
      gemText += ch.delta;
      gemThoughts += ch.reasoning ?? "";
    }
    expect(gemPayloads[0].generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(gemText).toBe("gem");
    expect(gemThoughts).toBe("");

    gemText = "";
    gemThoughts = "";
    for await (const ch of await gem.chatStream({
      messages: [{ role: "user", content: "hi" }],
      reasoning: true,
    })) {
      gemText += ch.delta;
      gemThoughts += ch.reasoning ?? "";
    }
    expect(gemPayloads[1].generationConfig?.thinkingConfig).toBeUndefined();
    expect(gemText).toBe("gem");
    expect(gemThoughts).toBe("hidden");
  });
});
