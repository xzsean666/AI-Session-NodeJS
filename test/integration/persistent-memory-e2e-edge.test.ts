import { describe, it, expect, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AIClient,
  DEFAULT_MEMORY_START_TAG,
  DEFAULT_MEMORY_END_TAG,
  InMemoryMemoryStorage,
  InvalidRequestError,
  LoadBalancedProvider,
  type IProvider,
  type ProviderChatRequest,
} from "../../src/index.js";

describe("Persistent Memory & Full SDK E2E Edge Cases", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      if (fs.existsSync(d)) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it("enforces disabled-memory guards and supports memory: { enabled: false } override and defaultTags", async () => {
    const provider: IProvider = {
      protocol: "openai",
      chat: async (req) => ({ role: "assistant", content: `sys:${req.system ?? ""}` }),
      chatStream: async function* () {
        yield { delta: "ok", done: true };
      },
    };

    const client = new AIClient({
      provider,
      dbPath: ":memory:",
      reasoning: false,
      memory: {
        enabled: true,
        defaultTags: ["global-default"],
      },
    });

    // Explicitly disable memory on a single session even though client enables it globally
    const disabled = client.session({
      userId: "u1",
      sessionId: "mem-off",
      memory: { enabled: false },
    });
    expect(disabled.getMemoryManager()).toBeUndefined();
    await expect(disabled.remember({ summary: "nope" })).rejects.toThrow(InvalidRequestError);
    expect(await disabled.recall("anything")).toEqual([]);
    const offRes = await disabled.chat("hello");
    expect(offRes.content).not.toContain(DEFAULT_MEMORY_START_TAG);

    // memory: true inherits client.defaultTags
    const enabled = client.session({
      userId: "u1",
      sessionId: "mem-default",
      memory: true,
    });
    await enabled.remember({ summary: "Default tag fact about Mars.", keywords: ["mars", "fact"] });
    const stats = await client.memory.getStats("user:u1", "global-default");
    expect(stats.activeMemories).toBe(1);

    await client.closeAsync();
  });

  it("supports standalone memoryDbPath and custom InMemoryMemoryStorage", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-mem-standalone-"));
    tempDirs.push(dir);
    const sessionDbPath = path.join(dir, "sessions.db");
    const memoryDbPath = path.join(dir, "memories.db");

    const mockProvider: IProvider = {
      protocol: "openai",
      chat: async () => ({ role: "assistant", content: "ok" }),
      chatStream: async function* () {
        yield { delta: "ok", done: true };
      },
    };

    const c1 = new AIClient({
      provider: mockProvider,
      dbPath: sessionDbPath,
      memory: { enabled: true, memoryDbPath },
    });
    await c1.memory.add({ userId: "u1", tags: ["split"], summary: "Stored in standalone DB.", keywords: ["standalone"] });
    await c1.closeAsync();

    expect(fs.existsSync(memoryDbPath)).toBe(true);

    const c2 = new AIClient({
      provider: mockProvider,
      dbPath: sessionDbPath,
      memory: { enabled: true, memoryDbPath },
    });
    expect((await c2.memory.list({ scope: "user:u1", tags: ["split"] }))).toHaveLength(1);
    await c2.closeAsync();

    // Custom InMemoryMemoryStorage
    const customMem = new InMemoryMemoryStorage();
    const c3 = new AIClient({
      provider: mockProvider,
      dbPath: ":memory:",
      memory: { enabled: true, storage: customMem },
    });
    await c3.memory.add({ userId: "u1", tags: ["mem"], summary: "In-memory adapter.", keywords: ["adapter"] });
    expect(await c3.memory.list({ scope: "user:u1" })).toHaveLength(1);
    await c3.closeAsync();
  });

  it("supports injectionPosition system-tail, multimodal ephemeral-context injection, and tight maxContextTokens trimming", async () => {
    const seen: ProviderChatRequest[] = [];
    const provider: IProvider = {
      protocol: "openai",
      chat: async (req) => {
        seen.push(req);
        return { role: "assistant", content: "ok" };
      },
      chatStream: async function* () {
        yield { delta: "ok", done: true };
      },
    };

    const client = new AIClient({
      provider,
      dbPath: ":memory:",
      contextOptions: {
        maxContextTokens: 180,
        compactThresholdTokens: 9999,
        autoCompact: false,
      },
      memory: { enabled: true },
    });

    await client.memory.add({
      userId: "u1",
      tags: ["mm"],
      summary: "User prefers concise bullet replies for screenshot reviews.",
      keywords: ["screenshot", "bullet", "concise"],
      kind: "preference",
      importance: 0.9,
    });

    // system-tail appends retrieved memory to system prompt
    const sysTail = client.session({
      userId: "u1",
      sessionId: "sys-tail",
      system: "BASE_SYS",
      memory: { tags: ["mm"], injectionPosition: "system-tail" },
    });
    await sysTail.chat("Review this screenshot using concise bullet points");
    expect(seen[0].system).toContain("BASE_SYS");
    expect(seen[0].system).toContain("<retrieved_memory_context>");
    expect(seen[0].system).toContain("bullet replies");

    // ephemeral-context with multimodal content array prepends a text block without mutating history
    const mmSession = client.session({
      userId: "u1",
      sessionId: "mm-eph",
      system: "BASE_SYS",
      memory: { tags: ["mm"], injectionPosition: "ephemeral-context" },
    });
    await mmSession.chat("First long message " + "alpha ".repeat(30));
    await mmSession.chat({
      role: "user",
      content: [
        { type: "text", text: "Review this screenshot with concise bullet format" },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      ],
    });
    const lastReq = seen[seen.length - 1];
    expect(lastReq.system).not.toContain("<retrieved_memory_context>");
    const lastUser = lastReq.messages[lastReq.messages.length - 1];
    expect(Array.isArray(lastUser.content)).toBe(true);
    const firstPart = (lastUser.content as any[])[0];
    expect(firstPart.type).toBe("text");
    expect(firstPart.text).toContain("<retrieved_memory_context>");
    // History stays completely clean (no injected memory block persisted)
    const hist = await mmSession.getHistory();
    expect(JSON.stringify(hist)).not.toContain("<retrieved_memory_context>");
    // Oldest non-final message trimmed to keep combined prompt under maxContextTokens
    expect(lastReq.messages.length).toBeLessThan(hist.length);

    await client.closeAsync();
  });

  it("supports extractMode: async with extractProvider without altering system prompt or forcing noCache", async () => {
    const mainRequests: ProviderChatRequest[] = [];
    const mainProvider: IProvider = {
      protocol: "openai",
      chat: async (req) => {
        mainRequests.push(req);
        return { role: "assistant", content: "Noted your timezone." };
      },
      chatStream: async function* (req) {
        mainRequests.push(req);
        yield { delta: "Streamed timezone reply.", done: true };
      },
    };
    const extractProvider: IProvider = {
      protocol: "openai",
      chat: async () => ({
        role: "assistant",
        content: '{"skip":false,"summary":"User timezone is Asia/Tokyo.","keywords":["timezone","tokyo"],"kind":"preference","importance":0.85}',
      }),
      chatStream: async function* () {
        yield { delta: "", done: true };
      },
    };

    const client = new AIClient({
      provider: mainProvider,
      dbPath: ":memory:",
      cache: true,
      reasoning: false,
      memory: {
        enabled: true,
        extractMode: "async",
        extractProvider,
      },
    });

    const s = client.session({
      userId: "u_async",
      sessionId: "s_async",
      system: "STATIC_SYSTEM_PROMPT",
      memory: ["prefs"],
    });

    await s.chat("My timezone is Asia/Tokyo, please remember.");
    await s.flushMemory();

    // System prompt untouched; noCache NOT forced in async mode
    expect(mainRequests[0].system).toBe("STATIC_SYSTEM_PROMPT");
    expect(mainRequests[0].customOptions?.noCache).toBeUndefined();
    expect(mainRequests[0].reasoning).toBe(false);

    // Async extraction persisted memory cleanly
    const recalled = await s.recall("timezone tokyo");
    expect(recalled).toHaveLength(1);
    expect(recalled[0].memory.summary).toContain("Asia/Tokyo");

    await client.closeAsync();
  });

  it("preserves memory across fork(), clearHistory(), delete(), and loadSession() snapshot restoration", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-mem-lifecycle-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "lifecycle.db");

    const provider: IProvider = {
      protocol: "openai",
      chat: async () => ({ role: "assistant", content: "ok" }),
      chatStream: async function* () {
        yield { delta: "ok", done: true };
      },
    };

    const client1 = new AIClient({
      provider,
      dbPath,
      reasoning: false,
      memory: { enabled: true },
    });

    await client1.memory.add({
      userId: "admin",
      tags: ["shared:handbook"],
      summary: "Handbook code is HB-404.",
      keywords: ["handbook", "hb-404"],
      allowSharedWrite: true,
    });

    const orig = client1.session({
      userId: "alice",
      sessionId: "orig",
      memory: {
        readTags: ["shared:handbook", "notes"],
        writeTags: ["notes"],
        injectionPosition: "system-tail",
        allowSharedWrite: false,
      },
    });
    await orig.chat("Hello");
    await orig.remember({ summary: "Alice prefers GraphQL API.", keywords: ["graphql", "api"] });

    // Fork inherits memoryConfig and shares persistent memories
    const forked = await orig.fork("forked");
    expect((await forked.recall("graphql api"))).toHaveLength(1);
    expect((await forked.recall("handbook hb-404"))).toHaveLength(1);

    // clearHistory() and delete() do NOT wipe persistent cross-session memories
    await orig.clearHistory();
    expect(await orig.getHistory()).toHaveLength(0);
    expect(await orig.recall("graphql api")).toHaveLength(1);

    await orig.delete();
    await client1.closeAsync();

    // Restart & loadSession on forked session restores full readTags/writeTags/injectionPosition snapshot
    const client2 = new AIClient({
      provider,
      dbPath,
      reasoning: false,
      memory: { enabled: true },
    });
    const restored = await client2.loadSession("alice", "forked");
    expect(restored).not.toBeNull();
    expect(await restored!.recall("graphql api")).toHaveLength(1);
    expect(await restored!.recall("handbook hb-404")).toHaveLength(1);
    const data = await restored!.getData();
    expect(data.memoryConfig?.injectionPosition).toBe("system-tail");
    expect(data.memoryConfig?.readTags).toEqual(["shared:handbook", "notes"]);
    expect(data.memoryConfig?.writeTags).toEqual(["notes"]);

    await client2.closeAsync();
  });

  it("handles chat failure rollback, stream EOF holdback flush, zero-output stream error rollback, and throwing hooks", async () => {
    const events: string[] = [];
    let mode: "fail-chat" | "lt-eof" | "fail-stream" = "fail-chat";

    const provider: IProvider = {
      protocol: "openai",
      chat: async () => {
        if (mode === "fail-chat") throw new Error("network down");
        return { role: "assistant", content: "ok" };
      },
      chatStream: async function* () {
        if (mode === "fail-stream") throw new Error("stream boom");
        yield { delta: "Value is x <", done: false };
        yield { delta: "<", done: false };
        yield { delta: "", done: true };
      },
    };

    const client = new AIClient({
      provider,
      dbPath: ":memory:",
      memory: {
        enabled: true,
        hooks: {
          onMemoryRetrieved: () => {
            events.push("global-retrieved");
            throw new Error("global hook error");
          },
          onMemoryExtracted: () => {
            events.push("global-extracted");
          },
        },
      },
    });

    const s = client.session({
      userId: "u1",
      sessionId: "edge-err",
      memory: {
        tags: ["edge"],
        hooks: {
          onMemoryRetrieved: () => {
            events.push("session-retrieved");
            throw new Error("session hook error");
          },
          onMemoryExtracted: () => {
            events.push("session-extracted");
            throw new Error("session extract hook error");
          },
        },
      },
    });

    // 1. chat() failure rolls back user message and does not extract
    await expect(s.chat("Will fail right away")).rejects.toThrow("network down");
    expect(await s.getHistory()).toHaveLength(0);
    expect(events).not.toContain("global-extracted");

    // 2. stream() EOF holdback flushes trailing literal "<<" verbatim
    mode = "lt-eof";
    const st = await s.stream("Show comparison operator");
    expect(await st.text()).toBe("Value is x <<");
    expect((await s.getHistory())[1].content).toBe("Value is x <<");
    expect(events).toContain("global-extracted");
    expect(events).toContain("session-extracted");

    // 3. stream() error with zero visible output rolls back user message
    mode = "fail-stream";
    await expect(async () => {
      for await (const _ of await s.chatStream("Will fail stream")) {
        // consume
      }
    }).rejects.toThrow("stream boom");
    expect(await s.getHistory()).toHaveLength(2);

    await client.closeAsync();
  });

  it("runs RAG + Compaction + Persistent Memory + LoadBalancer Pinning + ResponseCache + reasoning:false together", async () => {
    const docsPath = path.resolve(process.cwd(), "examples/docs-sample");
    const calls: ProviderChatRequest[] = [];
    const lb = new LoadBalancedProvider({
      protocol: "openai",
      model: "mock-model",
      strategy: "round-robin",
      sessionAffinity: true,
      fetch: async (_u, init) => {
        const body = JSON.parse(String(init?.body));
        calls.push({
          messages: body.messages,
          system: body.messages?.[0]?.role === "system" ? body.messages[0].content : undefined,
          reasoning: body.reasoning_effort,
        });
        const last = String(body.messages[body.messages.length - 1].content);
        const isCompact = String(body.messages[0]?.content ?? "").includes("summarizer");
        const content = isCompact
          ? "Compacted summary: discussed architecture and database."
          : last.includes("<retrieved_memory_context>") && last.includes("ORION-7")
            ? `Found codename ORION-7.${DEFAULT_MEMORY_START_TAG}{"skip":true}${DEFAULT_MEMORY_END_TAG}`
            : `Noted.${DEFAULT_MEMORY_START_TAG}{"skip":false,"summary":"Project codename is ORION-7 using PostgreSQL.","keywords":["orion-7","postgresql","codename"],"kind":"fact","importance":0.9}${DEFAULT_MEMORY_END_TAG}`;
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content } }],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
      targets: [
        {
          protocol: "openai",
          baseUrl: "https://t1.example.com/v1",
          apiKey: "k1",
          model: "mock-model",
        },
        {
          protocol: "openai",
          baseUrl: "https://t2.example.com/v1",
          apiKey: "k2",
          model: "mock-model",
        },
      ],
    });

    const client = new AIClient({
      provider: lb,
      dbPath: ":memory:",
      cache: true,
      reasoning: false,
      contextOptions: {
        maxContextTokens: 350,
        compactThresholdTokens: 160,
        keepRecentMessages: 2,
        autoCompact: true,
      },
      memory: { enabled: true },
    });

    const s1 = client.session({
      userId: "u_combo",
      sessionId: "s_combo_1",
      system: {
        prompt: "You are a concise architect.",
        path: docsPath,
        mode: "rag",
        maxKnowledgeTokens: 600,
      },
      memory: ["arch"],
    });

    const r1 = await s1.chat("Remember our architecture codename is ORION-7 using PostgreSQL.");
    expect(r1.content).toBe("Noted.");
    expect(r1.content).not.toContain(DEFAULT_MEMORY_START_TAG);
    expect(s1.getPinnedTargetInfo()?.index).toBe(0);

    // Every outgoing call disabled reasoning
    expect(calls.every((c) => (c.reasoning as unknown as string) === "none")).toBe(true);

    // Second turn on brand new session recalls persisted memory + RAG + stays pinned
    const s2 = client.session({
      userId: "u_combo",
      sessionId: "s_combo_2",
      system: {
        prompt: "You are a concise architect.",
        path: docsPath,
        mode: "rag",
        maxKnowledgeTokens: 600,
      },
      memory: ["arch"],
    });
    const r2 = await s2.chat("What is our ORION-7 codename and PostgreSQL rule?");
    expect(r2.content).toContain("ORION-7");
    expect(r2.content).not.toContain(DEFAULT_MEMORY_START_TAG);

    // Ensure compaction actually preserves full history cleanly on multi-turn session
    await s1.chat("Second turn adding more context details about deployment pipelines and Kubernetes autoscaling.");
    await s1.chat("Third turn adding observability details about OpenTelemetry tracing and Prometheus metrics.");
    expect((await s1.getHistory()).length).toBe(6);

    await client.closeAsync();
  });
});
