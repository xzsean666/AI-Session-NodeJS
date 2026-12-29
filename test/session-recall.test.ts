import { describe, it, expect, vi } from "vitest";
import {
  AIClient,
  SQLiteStorage,
  type IProvider,
  type ProviderChatRequest,
  type ProviderChatResponse,
  type SessionData,
} from "../src/index.js";
import {
  buildDeterministicRecallEntry,
  computeSessionRecallScore,
  extractVisibleMessages,
  isMeaningfulSession,
} from "../src/session/session-recall-utils.js";

function createMockProvider(
  handler: (req: ProviderChatRequest) => Partial<ProviderChatResponse> | Promise<Partial<ProviderChatResponse>>
): IProvider {
  return {
    protocol: "openai",
    chat: vi.fn(async (req) => {
      const res = await handler(req);
      return { role: "assistant" as const, content: res.content ?? "", ...res };
    }),
    chatStream: vi.fn(async () =>
      (async function* () {
        yield { delta: "ok", done: true };
      })()
    ),
  };
}

function makeSession(overrides: Partial<SessionData> & { userId: string; sessionId: string }): SessionData {
  const now = Date.now();
  return {
    messages: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("session-recall-utils", () => {
  it("filters out empty, system/tool-only, and trivial greeting-only sessions", () => {
    expect(isMeaningfulSession(extractVisibleMessages([]))).toBe(false);
    expect(
      isMeaningfulSession(
        extractVisibleMessages([
          { id: "1", role: "system", content: "You are helpful.", createdAt: 1 },
          { id: "2", role: "tool", content: '{"places":[]}', name: "search_places", createdAt: 2 },
        ])
      )
    ).toBe(false);
    expect(
      isMeaningfulSession(
        extractVisibleMessages([
          { id: "1", role: "user", content: "你好", createdAt: 1 },
          { id: "2", role: "assistant", content: "你好！有什么可以帮您？", createdAt: 2 },
        ])
      )
    ).toBe(false);
    expect(
      isMeaningfulSession(
        extractVisibleMessages([
          { id: "1", role: "user", content: "帮我推荐涩谷评分高的拉面店", createdAt: 1 },
          { id: "2", role: "assistant", content: "可以看看一兰或AFURI。", createdAt: 2 },
        ])
      )
    ).toBe(true);
  });

  it("excludes tool raw JSON and system messages from indexed searchText", () => {
    const entry = buildDeterministicRecallEntry(
      makeSession({
        userId: "u1",
        sessionId: "s1",
        messages: [
          { id: "1", role: "system", content: "SECRET_SYSTEM_PROMPT", createdAt: 1 },
          { id: "2", role: "user", content: "Recommend sushi in Ginza", createdAt: 2 },
          {
            id: "3",
            role: "tool",
            name: "search_places",
            content: '{"hugePayload":"NOISY_TOOL_MARKER"}',
            createdAt: 3,
          },
          { id: "4", role: "assistant", content: "Try Sukiyabashi Jiro or Kyubey.", createdAt: 4 },
        ],
      })
    );
    expect(entry.searchText).not.toContain("SECRET_SYSTEM_PROMPT");
    expect(entry.searchText).not.toContain("NOISY_TOOL_MARKER");
    expect(entry.searchText).toContain("Ginza");
    expect(entry.searchText).toContain("Kyubey");
  });

  it("applies recency decay, pinned salience boost, and channel weights", () => {
    const now = Date.now();
    const recentSide = buildDeterministicRecallEntry(
      makeSession({
        userId: "u1",
        sessionId: "side_recent",
        metadata: { channel: "side" },
        updatedAt: now - 1000,
        messages: [
          { id: "1", role: "user", content: "Shibuya ramen recommendation please", createdAt: now - 2000 },
          { id: "2", role: "assistant", content: "Try AFURI.", createdAt: now - 1000 },
        ],
      })
    );
    const oldMain = buildDeterministicRecallEntry(
      makeSession({
        userId: "u1",
        sessionId: "main_old",
        metadata: { channel: "main" },
        updatedAt: now - 20 * 86_400_000,
        messages: [
          { id: "1", role: "user", content: "Shibuya ramen recommendation please", createdAt: now - 20 * 86_400_000 },
          { id: "2", role: "assistant", content: "Try AFURI.", createdAt: now - 20 * 86_400_000 },
        ],
      })
    );
    const pinnedOld = buildDeterministicRecallEntry(
      makeSession({
        userId: "u1",
        sessionId: "side_pinned",
        metadata: { channel: "side", pinned: true },
        updatedAt: now - 20 * 86_400_000,
        messages: [
          { id: "1", role: "user", content: "Shibuya ramen recommendation please", createdAt: now - 20 * 86_400_000 },
          { id: "2", role: "assistant", content: "Try AFURI.", createdAt: now - 20 * 86_400_000 },
        ],
      })
    );

    const scoring = { channelWeights: { side: 1, main: 0.8 } };
    const sRecent = computeSessionRecallScore({ entry: recentSide, relevanceScore: 0.8, mode: "query", now, scoring });
    const sOldMain = computeSessionRecallScore({ entry: oldMain, relevanceScore: 0.8, mode: "query", now, scoring });
    const sPinnedOld = computeSessionRecallScore({ entry: pinnedOld, relevanceScore: 0.8, mode: "query", now, scoring });

    expect(sRecent.score).toBeGreaterThan(sPinnedOld.score);
    expect(sPinnedOld.score).toBeGreaterThan(sOldMain.score);
  });
});

describe("AIClient + SessionRecallService (SQLite)", () => {
  it("supports listSessionSummaries with excludeEmpty and skips empty sessions in recall", async () => {
    const provider = createMockProvider(() => ({ content: "Sure, I can help with that!" }));
    const storage = new SQLiteStorage({ dbPath: ":memory:" });
    const client = new AIClient({
      provider,
      storage,
      sessionRecall: {
        enabled: true,
        summary: { enabled: false },
      },
    });

    const emptySession = makeSession({ userId: "u1", sessionId: "empty_1", messages: [] });
    await storage.saveSession(emptySession);
    client.sessionRecall.onSessionUpdated(emptySession);

    const greetingOnly = makeSession({
      userId: "u1",
      sessionId: "greet_1",
      messages: [
        { id: "1", role: "user", content: "hi", createdAt: Date.now() },
        { id: "2", role: "assistant", content: "Hello!", createdAt: Date.now() },
      ],
    });
    await storage.saveSession(greetingOnly);
    client.sessionRecall.onSessionUpdated(greetingOnly);

    const real = makeSession({
      userId: "u1",
      sessionId: "real_1",
      metadata: { channel: "side" },
      messages: [
        { id: "1", role: "user", content: "Planning a Tokyo trip with sushi and ramen", createdAt: Date.now() },
        { id: "2", role: "assistant", content: "I recommend Ginza sushi and Shibuya ramen.", createdAt: Date.now() },
      ],
    });
    await storage.saveSession(real);
    client.sessionRecall.onSessionUpdated(real);

    const summaries = await storage.listSessionSummaries!("u1", { excludeEmpty: true });
    expect(summaries.map((s) => s.sessionId)).not.toContain("empty_1");
    expect(summaries.length).toBe(2);

    const recent = await client.sessionRecall.search("u1", { limit: 5 });
    expect(recent.map((r) => r.entry.sessionId)).toEqual(["real_1"]);

    await client.closeAsync();
  });

  it("gates LLM recallSummary by minTurns, minTotalChars, minNewTurns, cooldownMs, and never bumps ai_sessions.version", async () => {
    const provider = createMockProvider((req) => {
      if (req.system?.includes("summarize a single chat session")) {
        return {
          content: JSON.stringify({
            summary: "Tokyo itinerary covering Ginza sushi and ramen.",
            keywords: ["Tokyo", "sushi", "ramen"],
          }),
        };
      }
      return { content: "Detailed Tokyo recommendation response." };
    });

    const storage = new SQLiteStorage({ dbPath: ":memory:" });
    const client = new AIClient({
      provider,
      storage,
      sessionRecall: {
        enabled: true,
        summary: {
          enabled: true,
          minTurns: 2,
          minTotalChars: 120,
          minNewTurns: 3,
          cooldownMs: 60_000,
          debounceMs: 0,
        },
      },
    });

    const s = client.session({ userId: "u1", sessionId: "trip_1", metadata: { channel: "side" } });
    // Turn 1: below minTurns (2) -> no summary LLM call
    await s.chat("Tell me about Tokyo food spots in Shibuya and Ginza for a weekend trip.");
    await client.sessionRecall.flush();
    const callsAfterTurn1 = (provider.chat as ReturnType<typeof vi.fn>).mock.calls.filter((c) =>
      c[0].system?.includes("summarize a single chat session")
    ).length;
    expect(callsAfterTurn1).toBe(0);

    // Turn 2: meets minTurns + minTotalChars -> 1 summary LLM call
    const versionBefore = (await storage.loadSession("u1", "trip_1"))?.version;
    await s.chat(
      "Also include quiet coffee shops near Omotesando and any reservation rules I should know before visiting."
    );
    await client.sessionRecall.flush();
    const versionAfter = (await storage.loadSession("u1", "trip_1"))?.version;

    const summaryCallsAfterTurn2 = (provider.chat as ReturnType<typeof vi.fn>).mock.calls.filter((c) =>
      c[0].system?.includes("summarize a single chat session")
    ).length;
    expect(summaryCallsAfterTurn2).toBe(1);

    const entry = client.sessionRecall.store.get("u1", "trip_1");
    expect(entry?.summarySource).toBe("llm");
    expect(entry?.summary).toContain("Tokyo itinerary");

    // Version should only bump from the chat turn itself, NOT from background recallSummary!
    expect(versionAfter).toBe((versionBefore ?? 0) + 1);

    // Turn 3: delta (1 new turn < minNewTurns 3) and cooldown -> no extra summary call
    await s.chat("What about late night izakaya options near Shinjuku Station?");
    await client.sessionRecall.flush();
    const summaryCallsAfterTurn3 = (provider.chat as ReturnType<typeof vi.fn>).mock.calls.filter((c) =>
      c[0].system?.includes("summarize a single chat session")
    ).length;
    expect(summaryCallsAfterTurn3).toBe(1);

    await client.closeAsync();
  });

  it("enforces closure-bound userId, token caps, deduplication, and explicit vs low-confidence prefill", async () => {
    const provider = createMockProvider(() => ({ content: "ok" }));
    const storage = new SQLiteStorage({ dbPath: ":memory:" });
    const client = new AIClient({
      provider,
      storage,
      sessionRecall: {
        enabled: true,
        summary: { enabled: false },
        highConfidenceThreshold: 0.9,
        maxIndexItems: 3,
        maxIndexTokens: 350,
        maxPrefillSessions: 1,
        maxPrefillTokens: 400,
        maxContextTokens: 300,
      },
    });

    const u1Side = makeSession({
      userId: "u1",
      sessionId: "u1_s1",
      metadata: { channel: "side", title: "Ginza Sushi" },
      messages: [
        { id: "1", role: "user", content: "Compare omakase sushi restaurants in Ginza", createdAt: Date.now() - 5000 },
        { id: "2", role: "assistant", content: "Kyubey and Sushi Saito are top options.".repeat(20), createdAt: Date.now() - 4000 },
      ],
    });
    const u2Secret = makeSession({
      userId: "u2",
      sessionId: "u2_secret",
      metadata: { channel: "side", title: "Private" },
      messages: [
        { id: "1", role: "user", content: "Ginza sushi private reservation code 9999", createdAt: Date.now() },
        { id: "2", role: "assistant", content: "Noted secret 9999.", createdAt: Date.now() },
      ],
    });
    await storage.saveSession(u1Side);
    await storage.saveSession(u2Secret);
    client.sessionRecall.onSessionUpdated(u1Side);
    client.sessionRecall.onSessionUpdated(u2Secret);

    // Explicit prefill loads u1_s1 body and ignores u2_secret (cross-user isolation).
    const prefill = await client.sessionRecall.buildPrefillContext("u1", "continue", {
      relatedSessionIds: ["u1_s1", "u2_secret"],
      excludeSessionIds: ["current_main"],
    });
    expect(prefill.prefillBlock).toContain("u1_s1");
    expect(prefill.prefillBlock).not.toContain("u2_secret");
    expect(prefill.indexBlock).toContain("loaded");
    // Only 1 referenced entry (deduplicated)
    expect(prefill.referenced.filter((r) => r.sessionId === "u1_s1").length).toBe(1);

    // Tools must NOT expose userId in JSON schema and must block cross-user reads.
    const { searchTool, readTool } = client.sessionRecall.createTools({
      userId: "u1",
      excludeSessionIds: ["current_main"],
    });
    expect((searchTool.parameters as { properties?: Record<string, unknown> }).properties?.userId).toBeUndefined();
    expect((readTool.parameters as { properties?: Record<string, unknown> }).properties?.userId).toBeUndefined();

    const searchRes = (await searchTool.execute!(
      { query: "Ginza sushi" },
      { callId: "c1", toolName: "search_sessions", userId: "u1", sessionId: "current_main" }
    )) as { sessions: Array<{ sessionId: string }> };
    expect(searchRes.sessions.map((s) => s.sessionId)).toEqual(["u1_s1"]);

    const crossRead = (await readTool.execute!(
      { sessionId: "u2_secret" },
      { callId: "c2", toolName: "read_session_context", userId: "u1", sessionId: "current_main" }
    )) as { error?: string };
    expect(crossRead.error).toBe("Session not found");

    const cappedRead = (await readTool.execute!(
      { sessionId: "u1_s1", maxTokens: 99999 },
      { callId: "c3", toolName: "read_session_context", userId: "u1", sessionId: "current_main" }
    )) as { tokens: number; truncated: boolean };
    expect(cappedRead.tokens).toBeLessThanOrEqual(320);
    expect(cappedRead.truncated).toBe(true);

    // Delete cleans recall index too
    await client.deleteSession("u1", "u1_s1");
    expect(client.sessionRecall.store.get("u1", "u1_s1")).toBeNull();

    await client.closeAsync();
  });

  it("uses isolated ':sessions' namespace for remote keywordExpand vector sync and search (fail-open)", async () => {
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      fetchCalls.push({ url, body });
      if (url.endsWith("/v1/kb/upsert")) {
        return new Response(JSON.stringify({ upserted: 1 }), { status: 200 });
      }
      if (url.endsWith("/v1/kb/search")) {
        return new Response(
          JSON.stringify({
            chunks: [{ docId: "s_vec", sourceId: "__session_recall__", heading: "h", content: "c", tokens: 10, score: 0.88 }],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v1/kb/delete")) {
        return new Response(JSON.stringify({ deleted: 1 }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const provider = createMockProvider(() => ({ content: "ok" }));
    const storage = new SQLiteStorage({ dbPath: ":memory:" });
    const client = new AIClient({
      provider,
      storage,
      keywordExpand: {
        baseUrl: "http://mock-vec:8787",
        namespace: "myapp",
        fetch: mockFetch as unknown as typeof fetch,
      },
      sessionRecall: {
        enabled: true,
        summary: { enabled: false, debounceMs: 0 },
      },
    });

    const sVec = makeSession({
      userId: "u1",
      sessionId: "s_vec",
      messages: [
        { id: "1", role: "user", content: "Best izakaya for group dinner in Ebisu", createdAt: Date.now() },
        { id: "2", role: "assistant", content: "Try Ebisu Yokocho for lively atmosphere.", createdAt: Date.now() },
      ],
    });
    await storage.saveSession(sVec);
    await client.sessionRecall.indexSession(sVec, { forceVector: true });

    const upsertCall = fetchCalls.find((c) => c.url.endsWith("/v1/kb/upsert"));
    expect(upsertCall?.body.namespace).toBe("myapp:sessions");
    expect(upsertCall?.body.pool).toBe("tag");
    expect(upsertCall?.body.scope).toBe("user:u1");
    expect(upsertCall?.body.tags).toEqual(["sessions"]);

    const hits = await client.sessionRecall.search("u1", { query: "group drinks Tokyo" });
    expect(hits.map((h) => h.entry.sessionId)).toContain("s_vec");

    const searchCall = fetchCalls.find((c) => c.url.endsWith("/v1/kb/search"));
    expect(searchCall?.body.namespace).toBe("myapp:sessions");
    expect(searchCall?.body.scopes).toEqual([{ scope: "user:u1", tag: "sessions" }]);

    await client.deleteSession("u1", "s_vec");
    const delCall = fetchCalls.find((c) => c.url.endsWith("/v1/kb/delete"));
    expect(delCall?.body.namespace).toBe("myapp:sessions");

    await client.closeAsync();
  });
});
