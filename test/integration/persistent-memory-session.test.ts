import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AIClient,
  DEFAULT_MEMORY_START_TAG,
  DEFAULT_MEMORY_END_TAG,
  InvalidRequestError,
  type IProvider,
  type ProviderChatRequest,
} from "../../src/index.js";

describe("Persistent Memory Session Integration (TASK-019)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      if (fs.existsSync(d)) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it("strips hidden memory blocks in chat(), chatStream(), stream(), getHistory(), and export()", async () => {
    const capturedRequests: ProviderChatRequest[] = [];
    const memoryJson = JSON.stringify({
      skip: false,
      summary: "用户偏好 TypeScript 严格模式和暗黑主题。",
      keywords: ["typescript", "严格模式", "暗黑主题", "偏好"],
      kind: "preference",
      importance: 0.9,
    });

    const mockProvider: IProvider = {
      protocol: "openai",
      chat: async (req) => {
        capturedRequests.push(req);
        return {
          role: "assistant",
          content: `好的，我已了解你的偏好。${DEFAULT_MEMORY_START_TAG}${memoryJson}${DEFAULT_MEMORY_END_TAG}\n`,
        };
      },
      chatStream: async (req) => (async function* () {
        capturedRequests.push(req);
        const full = `流式回复内容。${DEFAULT_MEMORY_START_TAG}${memoryJson}${DEFAULT_MEMORY_END_TAG}\n`;
        // Emit 2 characters at a time to stress cross-chunk boundary stripping
        for (let i = 0; i < full.length; i += 2) {
          yield { delta: full.slice(i, i + 2), done: false };
        }
        yield { delta: "", done: true };
      })(),
    };

    const client = new AIClient({
      provider: mockProvider,
      dbPath: ":memory:",
      cache: true,
      memory: { enabled: true, extractMode: "inline" },
    });
    const s1 = client.session({
      userId: "u1",
      sessionId: "s1",
      system: "You are a helpful coding assistant.",
      memory: ["coding"],
    });

    // Inline mode must pass noCache: true
    const r1 = await s1.chat("我喜欢 TypeScript 严格模式和暗黑主题");
    expect(r1.content).toBe("好的，我已了解你的偏好。");
    expect(r1.content).not.toContain(DEFAULT_MEMORY_START_TAG);
    expect(capturedRequests[0].customOptions?.noCache).toBe(true);

    // Streaming zero-leak verification
    const stream = await s1.stream("请继续保持这个暗黑主题风格");
    const streamedText = await stream.text();
    expect(streamedText).toBe("流式回复内容。");
    expect(streamedText).not.toContain(DEFAULT_MEMORY_START_TAG);
    expect(streamedText).not.toContain("严格模式");

    // Verify history & export are completely clean and contain NO ephemeral memory container
    const history = await s1.getHistory();
    for (const msg of history) {
      expect(String(msg.content)).not.toContain(DEFAULT_MEMORY_START_TAG);
      expect(String(msg.content)).not.toContain("<retrieved_memory_context>");
    }
    const mdExport = await s1.export("markdown");
    expect(mdExport).not.toContain(DEFAULT_MEMORY_START_TAG);
    expect(mdExport).not.toContain("<retrieved_memory_context>");

    // Cross-session inheritance with same tag!
    const s2 = client.session({
      userId: "u1",
      sessionId: "s2",
      system: "You are a helpful coding assistant.",
      memory: ["coding"],
    });
    await s2.chat("我的暗黑主题和 TypeScript 偏好是什么？");

    const reqForS2 = capturedRequests[capturedRequests.length - 1];
    // KV-cache invariant: system prompt MUST remain identical across turns (ephemeral-context!)
    expect(reqForS2.system).toBe(capturedRequests[0].system);
    // Ephemeral retrieved memory container MUST be injected in outgoing user message copy
    const lastUserContent = String(reqForS2.messages[reqForS2.messages.length - 1].content);
    expect(lastUserContent).toContain("<retrieved_memory_context>");
    expect(lastUserContent).toContain("暗黑主题");

    // Manual remember() / recall()
    await s2.remember({
      summary: "Project repository uses pnpm workspace.",
      keywords: ["pnpm", "workspace"],
      kind: "fact",
    });
    const recalled = await s2.recall("pnpm workspace");
    expect(recalled.length).toBeGreaterThanOrEqual(1);

    await client.closeAsync();
  });

  it("enforces read/write separation and blocks unauthorized shared writes", async () => {
    const mockProvider: IProvider = {
      protocol: "openai",
      chat: async () => ({ role: "assistant", content: "ok" }),
      chatStream: async () => (async function* () {
        yield { delta: "ok", done: true };
      })(),
    };

    const client = new AIClient({ provider: mockProvider, dbPath: ":memory:" });

    // Writing shared tag without allowSharedWrite throws immediately
    expect(() =>
      client.session({
        userId: "u1",
        sessionId: "bad",
        memory: ["shared:company-sop"],
      })
    ).toThrow(InvalidRequestError);

    // Seed shared memory via authorized manager call
    await client.memory.add({
      userId: "admin",
      tags: ["shared:company-sop"],
      summary: "公司报销审批需提供电子发票。",
      keywords: ["报销", "审批", "电子发票"],
      kind: "rule",
      allowSharedWrite: true,
    });

    // Regular user reads shared SOP + writes only to own private tag
    const seenSystems: Array<string | undefined> = [];
    const seenMessages: Array<string> = [];
    const inspectingProvider: IProvider = {
      protocol: "openai",
      chat: async (req) => {
        seenSystems.push(req.system);
        seenMessages.push(String(req.messages[req.messages.length - 1].content));
        return { role: "assistant", content: "收到" };
      },
      chatStream: async () => (async function* () {
        yield { delta: "收到", done: true };
      })(),
    };

    const client2 = new AIClient({
      provider: inspectingProvider,
      dbPath: ":memory:",
      memory: { enabled: true },
    });
    await client2.memory.add({
      userId: "admin",
      tags: ["shared:company-sop"],
      summary: "公司报销审批需提供电子发票。",
      keywords: ["报销", "审批", "电子发票"],
      kind: "rule",
      allowSharedWrite: true,
    });

    const userSession = client2.session({
      userId: "u1",
      sessionId: "s-sop",
      memory: {
        readTags: ["shared:company-sop", "personal"],
        writeTags: ["personal"],
      },
    });
    await userSession.chat("报销需要什么材料？");
    expect(seenMessages[0]).toContain("电子发票");

    await client.closeAsync();
    await client2.closeAsync();
  });

  it("persists and restores SQLite memories and session memoryConfig across AIClient restarts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-client-mem-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "app.db");

    const mockProvider: IProvider = {
      protocol: "openai",
      chat: async (req) => {
        const last = String(req.messages[req.messages.length - 1].content);
        if (last.includes("记住")) {
          return {
            role: "assistant",
            content:
              `已记住。${DEFAULT_MEMORY_START_TAG}` +
              JSON.stringify({
                skip: false,
                summary: "用户的部署环境是 AWS Tokyo ap-northeast-1。",
                keywords: ["aws", "tokyo", "ap-northeast-1", "部署"],
                kind: "fact",
                importance: 0.9,
              }) +
              `${DEFAULT_MEMORY_END_TAG}`,
          };
        }
        return {
          role: "assistant",
          content: last.includes("ap-northeast-1") ? "FOUND_AWS_MEMORY" : "MISSING",
        };
      },
      chatStream: async () => (async function* () {
        yield { delta: "", done: true };
      })(),
    };

    const client1 = new AIClient({ provider: mockProvider, dbPath });
    const s1 = client1.session({
      userId: "u1",
      sessionId: "restart-s1",
      memory: ["infra"],
    });
    await s1.chat("请记住我的部署环境是 AWS Tokyo ap-northeast-1");
    await client1.closeAsync();

    // Restart client pointing to the SAME SQLite file
    const client2 = new AIClient({ provider: mockProvider, dbPath });
    const loaded = await client2.loadSession("u1", "restart-s1");
    expect(loaded).not.toBeNull();
    expect(loaded!.getMemoryManager()).toBeDefined();

    const reply = await loaded!.chat("我的 AWS 部署区域是哪里？");
    expect(reply.content).toBe("FOUND_AWS_MEMORY");

    await client2.closeAsync();
  });

  it("handles aborted streams without leaking partial memory blocks", async () => {
    const controller = new AbortController();
    const mockProvider: IProvider = {
      protocol: "openai",
      chat: async () => ({ role: "assistant", content: "" }),
      chatStream: async () => (async function* () {
        yield { delta: "Partial answer ", done: false };
        yield { delta: `${DEFAULT_MEMORY_START_TAG}{"skip":false,"summary":"HALF_SECRET`, done: false };
        controller.abort();
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      })(),
    };

    const client = new AIClient({
      provider: mockProvider,
      dbPath: ":memory:",
      memory: { enabled: true, extractMode: "inline" },
    });
    const s = client.session({ userId: "u1", sessionId: "abort-s", memory: true });

    let received = "";
    await expect(async () => {
      for await (const ch of await s.chatStream("Tell me something", { signal: controller.signal })) {
        received += ch.delta;
      }
    }).rejects.toThrow();

    expect(received).toBe("Partial answer ");
    expect(received).not.toContain("HALF_SECRET");
    expect(received).not.toContain(DEFAULT_MEMORY_START_TAG);

    const history = await s.getHistory();
    expect(history[1].content).toBe("Partial answer ");
    expect((await client.memory.getStats("user:u1")).activeMemories).toBe(0);

    await client.closeAsync();
  });
});
