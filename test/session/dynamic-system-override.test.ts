import { describe, expect, it } from "vitest";
import {
  AIClient,
  ContextManager,
  MemoryStorage,
  type IProvider,
  type ProviderChatRequest,
  type ProviderChatResponse,
  type ProviderChunkResponse,
  type SessionData,
} from "../../src/index.js";

function createRecordingProvider() {
  const chatRequests: ProviderChatRequest[] = [];
  const streamRequests: ProviderChatRequest[] = [];

  const provider: IProvider = {
    protocol: "mock",
    async chat(req: ProviderChatRequest): Promise<ProviderChatResponse> {
      chatRequests.push(req);
      return {
        role: "assistant",
        content: req.responseFormat ? JSON.stringify({ ok: true }) : "ok",
        stopReason: "stop",
      };
    },
    async chatStream(req: ProviderChatRequest): Promise<AsyncIterable<ProviderChunkResponse>> {
      streamRequests.push(req);
      return (async function* () {
        yield { delta: "stream-ok", done: true, role: "assistant" };
      })();
    },
  };

  return { provider, chatRequests, streamRequests };
}

describe("Session per-turn system override", () => {
  it("uses options.system on Turn 2+ for chat(), stream(), and chatJson() without mutating stored systemContext", async () => {
    const { provider, chatRequests, streamRequests } = createRecordingProvider();
    const storage = new MemoryStorage();
    const client = new AIClient({ provider, storage });

    const s1 = client.session({
      userId: "u1",
      sessionId: "sess-dyn",
      system: "STATIC_BASE_SYSTEM",
    });
    await s1.chat("turn 1");
    expect(chatRequests[0]?.system).toBe("STATIC_BASE_SYSTEM");

    // Reopen existing session with a different static system; persisted systemContext stays STATIC_BASE_SYSTEM,
    // while per-turn options.system MUST take effect on chat(), stream(), and chatJson().
    const s2 = client.session({
      userId: "u1",
      sessionId: "sess-dyn",
      system: "IGNORED_REOPEN_SYSTEM",
    });
    await s2.chat("turn 2", { system: "TURN_2_DYNAMIC_SYSTEM" });
    expect(chatRequests[1]?.system).toBe("TURN_2_DYNAMIC_SYSTEM");

    const stream = await s2.stream("turn 3", { system: "TURN_3_STREAM_SYSTEM" });
    for await (const _chunk of stream) {
      // drain
    }
    expect(streamRequests[0]?.system).toBe("TURN_3_STREAM_SYSTEM");

    await s2.chatJson("turn 4", {
      system: "TURN_4_JSON_SYSTEM",
      schema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    });
    expect(chatRequests[2]?.system).toBe("TURN_4_JSON_SYSTEM");

    // Explicitly passing empty string overrides persisted non-empty systemContext
    await s2.chat("turn 5", { system: "" });
    expect(chatRequests[3]?.system).toBe("");

    // Persisted sessionData.systemContext must remain unmodified
    const stored = await storage.loadSession("u1", "sess-dyn");
    expect(stored?.systemContext).toBe("STATIC_BASE_SYSTEM");
  });

  it("uses systemOverride for ContextManager token counting, compaction threshold, and projection", async () => {
    const { provider } = createRecordingProvider();
    const cm = new ContextManager({
      maxContextTokens: 200,
      compactThresholdTokens: 100,
      keepRecentMessages: 2,
      autoCompact: false,
    });
    const session: SessionData = {
      userId: "u1",
      sessionId: "sess-cm",
      systemContext: "OLD_SHORT",
      summary: "earlier summary",
      messages: [
        { id: "m1", role: "user", content: "hello", createdAt: 1 },
        { id: "m2", role: "assistant", content: "hi", createdAt: 2 },
        { id: "m3", role: "user", content: "next", createdAt: 3 },
      ],
      createdAt: 1,
      updatedAt: 3,
    };

    const longOverride = "A".repeat(800);
    expect(cm.shouldCompact(session, 0)).toBe(false);
    expect(cm.shouldCompact(session, 0, longOverride)).toBe(true);

    const tokens = cm.calculateSessionTokens(session, longOverride);
    expect(tokens.systemTokens).toBeGreaterThan(
      cm.calculateSessionTokens(session).systemTokens
    );

    const built = await cm.buildContext(session, provider, {
      systemOverride: "DYNAMIC_TURN_BASE",
    });
    expect(built.system).toBe("DYNAMIC_TURN_BASE\n\n[Previous Conversation Summary]\nearlier summary");
    expect(session.systemContext).toBe("OLD_SHORT");
  });
});
