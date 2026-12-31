import { describe, expect, it } from "vitest";
import {
  AIClient,
  MemoryStorage,
  type IProvider,
  type ProviderChatRequest,
  type ProviderChatResponse,
  type ProviderChunkResponse,
  type ToolSpec,
} from "../../src/index.js";

function makeEchoTool(name = "lookup"): ToolSpec {
  return {
    name,
    description: "Lookup helper",
    parameters: {
      type: "object",
      properties: { q: { type: "string" } },
    },
    execute: async (args) => ({ ok: true, q: args.q }),
  };
}

describe("Session maxToolRounds final synthesis", () => {
  it("forces toolChoice='none' after maxToolRounds in chat()", async () => {
    const seenToolChoices: Array<ProviderChatRequest["toolChoice"]> = [];
    let callIdx = 0;

    const provider: IProvider = {
      protocol: "mock",
      async chat(req: ProviderChatRequest): Promise<ProviderChatResponse> {
        callIdx++;
        seenToolChoices.push(req.toolChoice);
        if (req.toolChoice === "none") {
          return {
            role: "assistant",
            content: "Final summary after tool rounds.",
            stopReason: "stop",
          };
        }
        return {
          role: "assistant",
          content: "",
          toolCalls: [{ id: `c_${callIdx}`, name: "lookup", arguments: { q: `step-${callIdx}` } }],
          stopReason: "tool_calls",
        };
      },
      async chatStream(): Promise<AsyncIterable<ProviderChunkResponse>> {
        throw new Error("unused");
      },
    };

    const client = new AIClient({ provider, storage: new MemoryStorage() });
    const session = client.session({
      userId: "u1",
      sessionId: "s-max-chat",
      maxToolRounds: 2,
      tools: [makeEchoTool()],
    });

    const result = await session.chat("Search deeply", { autoExecuteTools: true });
    expect(result.content).toBe("Final summary after tool rounds.");
    expect(result.toolRounds).toBe(2);
    expect(seenToolChoices).toEqual([undefined, "auto", "none"]);

    const history = await session.getHistory();
    const last = history[history.length - 1];
    expect(last?.role).toBe("assistant");
    expect(last?.content).toBe("Final summary after tool rounds.");
    expect(last?.toolCalls).toBeUndefined();
  });

  it("forces toolChoice='none' after maxToolRounds in chatStream()", async () => {
    const seenToolChoices: Array<ProviderChatRequest["toolChoice"]> = [];
    let callIdx = 0;

    const provider: IProvider = {
      protocol: "mock",
      async chat(): Promise<ProviderChatResponse> {
        throw new Error("unused");
      },
      async chatStream(req: ProviderChatRequest): Promise<AsyncIterable<ProviderChunkResponse>> {
        callIdx++;
        seenToolChoices.push(req.toolChoice);
        if (req.toolChoice === "none") {
          return (async function* () {
            yield { delta: "Streamed final ", role: "assistant", done: false };
            yield { delta: "answer.", role: "assistant", done: false };
            yield { delta: "", role: "assistant", done: true, stopReason: "stop" };
          })();
        }
        return (async function* () {
          yield {
            delta: "",
            role: "assistant",
            toolCalls: [{ id: `cs_${callIdx}`, name: "lookup", arguments: { q: `s-${callIdx}` } }],
            stopReason: "tool_calls",
            done: true,
          };
        })();
      },
    };

    const client = new AIClient({ provider, storage: new MemoryStorage() });
    const session = client.session({
      userId: "u1",
      sessionId: "s-max-stream",
      maxToolRounds: 2,
      tools: [makeEchoTool()],
    });

    const turn = await session.stream("Search deeply", { autoExecuteTools: true });
    let text = "";
    let doneCount = 0;
    for await (const chunk of turn) {
      if (chunk.delta) text += chunk.delta;
      if (chunk.done) doneCount++;
    }

    expect(text).toBe("Streamed final answer.");
    expect(doneCount).toBe(1);
    expect(seenToolChoices).toEqual([undefined, "auto", "none"]);

    const history = await session.getHistory();
    const last = history[history.length - 1];
    expect(last?.role).toBe("assistant");
    expect(last?.content).toBe("Streamed final answer.");
    expect(last?.toolCalls).toBeUndefined();
  });

  it("still strips dangling toolCalls if a provider ignores toolChoice='none'", async () => {
    const provider: IProvider = {
      protocol: "mock",
      async chat(): Promise<ProviderChatResponse> {
        return {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "stubborn", name: "lookup", arguments: { q: "again" } }],
          stopReason: "tool_calls",
        };
      },
      async chatStream(): Promise<AsyncIterable<ProviderChunkResponse>> {
        throw new Error("unused");
      },
    };

    const client = new AIClient({ provider, storage: new MemoryStorage() });
    const session = client.session({
      userId: "u1",
      sessionId: "s-stubborn",
      maxToolRounds: 1,
      tools: [makeEchoTool()],
    });

    const result = await session.chat("Loop", { autoExecuteTools: true });
    expect(result.toolRounds).toBe(1);
    const history = await session.getHistory();
    const last = history[history.length - 1];
    expect(last?.role).toBe("assistant");
    expect(last?.toolCalls).toBeUndefined();
  });
});
