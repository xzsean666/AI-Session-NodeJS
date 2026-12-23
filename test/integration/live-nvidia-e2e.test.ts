import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AIClient,
  AsyncMemoryExtractor,
  DEFAULT_MEMORY_START_TAG,
  DEFAULT_MEMORY_END_TAG,
  InvalidRequestError,
  LoadBalancedProvider,
  OpenAICompatibleProvider,
  createQueryExpander,
  parseScopedTag,
} from "../../src/index.js";

function parseEnv(filePath: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return env;
  for (const line of fs.readFileSync(filePath, "utf-8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx === -1) continue;
    const key = trimmed.slice(0, idx).trim();
    let val = trimmed.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    env[key] = val;
  }
  return env;
}

const RUN_LIVE = process.env.RUN_LIVE_E2E === "1";
const envPath = path.resolve(process.cwd(), ".env.nvidia");
const envFile = parseEnv(envPath);
const apiKey = process.env.AI_API_KEY || envFile.AI_API_KEY || envFile.OPENAI_API_KEY || "";
const baseUrl = process.env.AI_BASE_URL || envFile.AI_BASE_URL || "https://integrate.api.nvidia.com/v1";
const model = process.env.AI_MODEL || envFile.AI_MODEL || "nvidia/nemotron-3.5-lightning-30b-a3b";

describe.skipIf(!RUN_LIVE || !apiKey)("Live NVIDIA NIM E2E Suite (reasoning: false)", () => {
  let tmpDir: string;

  const providerConfig = {
    protocol: "openai" as const,
    baseUrl,
    apiKey,
    model,
    reasoning: false as const,
  };

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-session-live-vitest-"));
  });

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("1. disables reasoning mode cleanly and returns fast visible output", async () => {
    const ai = new AIClient({
      provider: providerConfig,
      dbPath: ":memory:",
      reasoning: false,
    });
    const s = ai.session({ userId: "live_r", sessionId: "r_off" });
    const res = await s.chat("Reply with ONLY the word PONG.", { maxTokens: 64, temperature: 0 });
    expect(res.content.toUpperCase()).toContain("PONG");
    expect(res.reasoning).toBeUndefined();
    await ai.closeAsync();
  }, 30_000);

  it("2. ResponseCache + CachedStorage + noCache bypass + stream cache replay", async () => {
    const ai = new AIClient({
      provider: {
        ...providerConfig,
        loadBalance: { strategy: "round-robin", sessionAffinity: true },
      },
      dbPath: ":memory:",
      cache: true,
      storageCache: true,
      reasoning: false,
    });

    const prompt = "Reply with ONLY the word PONG.";
    const r1 = await ai.session({ userId: "c1", sessionId: "c1" }).chat(prompt, {
      maxTokens: 64,
      temperature: 0,
    });
    expect(r1.content.toUpperCase()).toContain("PONG");
    expect(r1.cached).toBe(false);
    expect(r1.target?.baseUrl).toBe(baseUrl);

    const r2 = await ai.session({ userId: "c2", sessionId: "c2" }).chat(prompt, {
      maxTokens: 64,
      temperature: 0,
    });
    expect(r2.cached).toBe(true);
    expect(r2.target?.baseUrl).toBe(baseUrl);

    const r3 = await ai.session({ userId: "c3", sessionId: "c3" }).chat(prompt, {
      maxTokens: 64,
      temperature: 0,
      customOptions: { noCache: true },
    });
    expect(r3.cached).toBe(false);

    const streamPrompt = "Reply with ONLY the number 42.";
    const st1 = await ai.session({ userId: "sc1", sessionId: "sc1" }).stream(streamPrompt, {
      maxTokens: 64,
      temperature: 0,
    });
    expect(await st1.text()).toContain("42");

    let sawCached = false;
    for await (const ch of await ai.session({ userId: "sc2", sessionId: "sc2" }).chatStream(streamPrompt, {
      maxTokens: 64,
      temperature: 0,
    })) {
      if ((ch.raw as any)?.cached) sawCached = true;
    }
    expect(sawCached).toBe(true);

    await ai.closeAsync();
  }, 60_000);

  it("3. Multi-turn SQLite persistence, loadSession restoration, and session pinning", async () => {
    const dbPath = path.join(tmpDir, "persist.db");
    const lb = new LoadBalancedProvider({
      protocol: "openai",
      model,
      reasoning: false,
      targets: [
        { baseUrl, apiKey, model },
        { baseUrl, apiKey, model },
      ],
      strategy: "round-robin",
      sessionAffinity: true,
    });

    const ai1 = new AIClient({ provider: lb, dbPath, reasoning: false });
    const s = ai1.session({ userId: "u_e2e", sessionId: "s_persist" });
    await s.chat("My codename is FALCON-77. Reply OK.", { maxTokens: 64, temperature: 0 });
    const pin1 = s.getPinnedTargetInfo();
    expect(pin1?.index).toBeDefined();

    const r2 = await s.chat("What is my codename? Reply with just the codename.", {
      maxTokens: 64,
      temperature: 0,
    });
    expect(s.getPinnedTargetInfo()?.index).toBe(pin1?.index);
    expect(r2.content.toUpperCase()).toContain("FALCON-77");
    await ai1.closeAsync();

    const ai2 = new AIClient({ provider: providerConfig, dbPath, reasoning: false });
    const loaded = await ai2.loadSession("u_e2e", "s_persist");
    expect(loaded).not.toBeNull();
    expect(await loaded!.getHistory()).toHaveLength(4);
    expect(loaded!.getPinnedTargetInfo()?.index).toBe(pin1?.index);
    await ai2.closeAsync();
  }, 60_000);

  it("4. Streaming SessionStream DX with reasoning disabled", async () => {
    const ai = new AIClient({ provider: providerConfig, dbPath: ":memory:", reasoning: false });
    const s = ai.session({ userId: "u_stream", sessionId: "s_stream" });

    const stream = await s.stream("Name 3 programming languages separated by commas.", {
      maxTokens: 128,
      temperature: 0,
    });
    let chunks = 0;
    let reasoningChunks = 0;
    stream.onText(() => chunks++);
    stream.onReasoning(() => reasoningChunks++);
    const text = await stream.text();
    expect(text.trim().length).toBeGreaterThan(0);
    expect(chunks).toBeGreaterThan(0);
    expect(reasoningChunks).toBe(0);
    expect(await s.getHistory()).toHaveLength(2);
    await ai.closeAsync();
  }, 30_000);

  it("5. Knowledge Base RAG (examples/docs-sample + FTS5 BM25)", async () => {
    const docsPath = path.resolve(process.cwd(), "examples/docs-sample");
    const ai = new AIClient({ provider: providerConfig, dbPath: ":memory:", reasoning: false });
    await ai.knowledge.kb.register({
      id: "docs-sample",
      description: "Sample architecture documentation",
      path: docsPath,
      mode: "rag",
    });
    const s = ai.session({
      userId: "u_rag",
      sessionId: "s_rag",
      system: "You are a concise architect. Answer strictly based on the provided docs.",
      knowledge: {
        kbs: ["docs-sample"],
        maxTokens: 1500,
      },
    });
    expect(s.getKnowledgeService()).toBe(ai.knowledge);
    const r = await s.chat("Summarize one key architecture rule from the docs in one short sentence.", {
      maxTokens: 192,
      temperature: 0,
    });
    expect(r.content.trim().length).toBeGreaterThan(10);
    await ai.closeAsync();
  }, 45_000);

  it("6. Automatic Context Compaction preserves full history", async () => {
    const compactDbPath = path.join(tmpDir, "compact.db");
    const ai = new AIClient({
      provider: providerConfig,
      dbPath: compactDbPath,
      reasoning: false,
      contextOptions: {
        maxContextTokens: 350,
        compactThresholdTokens: 140,
        keepRecentMessages: 2,
        autoCompact: true,
      },
    });

    const s = ai.session({
      userId: "u_compact",
      sessionId: "s_compact",
      system: "Reply briefly in one sentence.",
    });

    await s.chat("First fact: my database is PostgreSQL 17 with pgvector for semantic search.", {
      maxTokens: 96,
      temperature: 0,
    });
    await s.chat("Second fact: our cluster runs on Kubernetes in Tokyo ap-northeast-1 with three zones.", {
      maxTokens: 96,
      temperature: 0,
    });
    const r3 = await s.chat("Third fact: our backend uses TypeScript on Node.js 24 with strict mode.", {
      maxTokens: 96,
      temperature: 0,
    });

    const summary = await s.getSummary();
    const history = await s.getHistory();
    expect(history).toHaveLength(6);
    expect(r3.compacted || Boolean(summary)).toBe(true);
    await ai.closeAsync();
  }, 60_000);

  it("7. Persistent Tag Memory: inline chat + stream zero-leak + cross-session + restart + recall", async () => {
    const memDbPath = path.join(tmpDir, "memory-e2e.db");
    const extracted: Array<{ skipped: boolean; reason?: string; summary?: string }> = [];
    const memoryErrors: Array<{ stage: string; detail?: string }> = [];

    const ai1 = new AIClient({
      provider: providerConfig,
      dbPath: memDbPath,
      cache: true,
      reasoning: false,
      memory: {
        enabled: true,
        retention: { enableConflictResolution: true },
        hooks: {
          onMemoryExtracted: (e) => {
            extracted.push({ skipped: e.skipped, reason: e.reason, summary: e.candidate?.summary });
          },
          onMemoryError: (e) => {
            memoryErrors.push({ stage: e.stage, detail: e.detail });
          },
        },
      },
    });

    const s1 = ai1.session({
      userId: "u_mem",
      sessionId: "mem_s1",
      system: "You are a concise helpful assistant.",
      memory: {
        tags: ["prefs"],
        customExtractRules: "Always extract user preferences, codenames, tools, and deployment rules with keywords.",
      },
    });

    const r1 = await s1.chat(
      "Please remember this durable preference: I prefer dark mode UI, use pnpm workspaces with TypeScript strict mode, and my project codename is ORION-99.",
      { maxTokens: 512, temperature: 0 }
    );
    expect(r1.content.trim().length).toBeGreaterThan(0);
    expect(r1.content).not.toContain(DEFAULT_MEMORY_START_TAG);
    expect(r1.content).not.toContain(DEFAULT_MEMORY_END_TAG);

    const stream = await s1.stream(
      "Also remember this rule: for production releases, always notify SRE and keep canary rollout at 10%.",
      { maxTokens: 512, temperature: 0 }
    );
    const streamed = await stream.text();
    expect(streamed.trim().length).toBeGreaterThan(0);
    expect(streamed).not.toContain(DEFAULT_MEMORY_START_TAG);
    expect(streamed).not.toContain(DEFAULT_MEMORY_END_TAG);

    const hist = await s1.getHistory();
    for (const m of hist) {
      expect(String(m.content)).not.toContain(DEFAULT_MEMORY_START_TAG);
      expect(String(m.content)).not.toContain("<retrieved_memory_context>");
    }
    expect(await s1.export("markdown")).not.toContain(DEFAULT_MEMORY_START_TAG);

    await ai1.flushMemory();
    const stats1 = await ai1.memory.getStats("user:u_mem", "prefs");
    expect(stats1.activeMemories).toBeGreaterThanOrEqual(1);
    expect(memoryErrors).toHaveLength(0);
    await ai1.closeAsync();

    // Reopen fresh client on same SQLite DB
    const ai2 = new AIClient({
      provider: providerConfig,
      dbPath: memDbPath,
      reasoning: false,
      memory: { enabled: true },
    });

    const loaded = await ai2.loadSession("u_mem", "mem_s1");
    expect(loaded).not.toBeNull();
    expect(loaded!.getMemoryManager()).toBeDefined();

    const s2 = ai2.session({
      userId: "u_mem",
      sessionId: "mem_s2",
      system: "Answer concisely using context when provided.",
      memory: ["prefs"],
    });
    const recalled = await s2.recall("ORION-99 dark mode TypeScript");
    expect(recalled.length).toBeGreaterThanOrEqual(1);

    const rCross = await s2.chat(
      "What is my project codename ORION-99 UI preference and canary rollout percentage?",
      { maxTokens: 256, temperature: 0 }
    );
    expect(rCross.content).not.toContain(DEFAULT_MEMORY_START_TAG);
    expect(rCross.content.toUpperCase()).toContain("ORION-99");
    await ai2.closeAsync();
  }, 90_000);

  it("8. Scoped Tag isolation, read/write separation, allowSharedWrite gate, consolidate, and export", async () => {
    const ai = new AIClient({ provider: providerConfig, dbPath: ":memory:", reasoning: false });

    expect(() => ai.session({ userId: "alice", sessionId: "bad1", memory: ["shared:sop"] })).toThrow(
      InvalidRequestError
    );
    expect(() =>
      ai.session({ userId: "bob", sessionId: "bad2", memory: { readTags: ["user:alice:private"] } })
    ).toThrow(InvalidRequestError);

    await ai.memory.add({
      userId: "admin",
      tags: ["shared:company-sop"],
      summary: "Company reimbursement requires electronic PDF invoice and approval code REIMB-2026.",
      keywords: ["reimbursement", "invoice", "reimb-2026", "approval"],
      kind: "rule",
      importance: 0.95,
      allowSharedWrite: true,
    });

    const alice = ai.session({
      userId: "alice",
      sessionId: "a1",
      memory: {
        readTags: ["shared:company-sop", "finance"],
        writeTags: ["finance"],
      },
    });
    await alice.remember({
      summary: "Alice personal travel budget limit is $2400 per trip.",
      keywords: ["travel", "budget", "2400"],
      kind: "fact",
      importance: 0.8,
    });

    const aliceReply = await alice.chat("What approval code REIMB-2026 is required for reimbursement?", {
      maxTokens: 128,
      temperature: 0,
    });
    expect(aliceReply.content).toContain("REIMB-2026");

    const bob = ai.session({ userId: "bob", sessionId: "b1", memory: ["finance"] });
    expect(await bob.recall("travel budget 2400 alice")).toHaveLength(0);

    const tags = await ai.memory.listTags("user:alice");
    expect(tags).toHaveLength(1);
    expect(tags[0].tag).toBe("finance");
    expect((await ai.memory.consolidate({ scope: "user:alice", tag: "finance", dryRun: true })).dryRun).toBe(true);
    expect(await ai.memory.export({ scope: "user:alice", format: "markdown" })).toContain("2400");

    await ai.closeAsync();
  }, 45_000);

  it("9. AsyncMemoryExtractor live secondary-call extraction with reasoning disabled", async () => {
    const extractorProvider = new OpenAICompatibleProvider({
      protocol: "openai",
      baseUrl,
      apiKey,
      model,
      reasoning: false,
    });
    const extractor = new AsyncMemoryExtractor({
      provider: extractorProvider,
      model,
      timeoutMs: 20_000,
      maxRetries: 1,
    });

    const res = await extractor.extract({
      userId: "u_async",
      sessionId: "s_async",
      userText: "We decided to migrate our cache layer from Memcached to Redis Cluster 7.2 next Monday.",
      assistantRawText: "Understood, I have noted your migration plan to Redis Cluster 7.2.",
      writeTags: [parseScopedTag("infra", "u_async")],
    });

    expect(res.ok).toBe(true);
    if (res.ok && !res.skipped) {
      expect(res.candidate.summary.toLowerCase()).toContain("redis");
    } else {
      throw new Error(`Expected non-skipped candidate, got ${JSON.stringify(res)}`);
    }
  }, 45_000);

  it("10. Live tag memory supersede evolution & cross-tag isolation", async () => {
    const ai = new AIClient({
      provider: providerConfig,
      dbPath: ":memory:",
      reasoning: false,
      memory: {
        enabled: true,
        retention: { enableConflictResolution: true },
      },
    });

    const sWork = ai.session({ userId: "u_evo", sessionId: "evo1", memory: ["work"] });
    const sPersonal = ai.session({ userId: "u_evo", sessionId: "evo2", memory: ["personal"] });

    await sWork.remember({
      summary: "Work staging cluster runs on port 8080.",
      keywords: ["work", "staging", "cluster", "port", "8080"],
      kind: "fact",
      importance: 0.8,
    });
    await sPersonal.remember({
      summary: "Personal home server runs on port 3000.",
      keywords: ["personal", "home", "server", "port", "3000"],
      kind: "fact",
      importance: 0.8,
    });

    // Supersede in work tag ONLY
    await sWork.remember({
      summary: "Work staging cluster migrated to port 9090.",
      keywords: ["work", "staging", "cluster", "port", "9090"],
      kind: "decision",
      importance: 0.95,
      supersedesHint: "Work staging cluster runs on port 8080",
    });

    const workHits = await sWork.recall("staging cluster port");
    expect(workHits.length).toBeGreaterThanOrEqual(1);
    expect(workHits[0].memory.summary).toContain("9090");
    // Personal tag is completely isolated
    const personalHits = await sPersonal.recall("home server port");
    expect(personalHits).toHaveLength(1);
    expect(personalHits[0].memory.summary).toContain("3000");

    const answer = await sWork.chat("Which port does the work staging cluster run on? Answer with just the port number.", {
      maxTokens: 64,
      temperature: 0,
    });
    expect(answer.content).toContain("9090");
    expect(answer.reasoning).toBeUndefined();

    await ai.closeAsync();
  }, 45_000);

  it("11. Live Tool Calling on English KB from Chinese & Japanese queries (metadata-only sources, zero content dup)", async () => {
    const ai = new AIClient({
      provider: providerConfig,
      dbPath: ":memory:",
      reasoning: false,
      knowledge: { enabled: true },
    });

    await ai.knowledge.kb.register({
      id: "billing-policy",
      title: "Billing Policy",
      description: "Authoritative English documentation for VIP refunds, cancellation windows, and SLA credits.",
      content: [
        "# Billing Policy",
        "## VIP Refund Window",
        "VIP members receive a 100% full refund within 45 calendar days using approval code VIP-REFUND-45.",
        "## SLA Credits",
        "Enterprise uptime SLA is 99.95%. Monthly downtime credits are issued automatically.",
      ].join("\n"),
    });

    // Chitchat should NOT trigger the knowledge tool unnecessarily
    const kbTool = ai.knowledge.createTool({
      name: "query_knowledge",
      kbs: ["billing-policy"],
      limit: 5,
      maxTokens: 1200,
    });
    const s = ai.session({
      userId: "u_tool_i18n",
      sessionId: "s_tool_i18n",
      system:
        "You are a concise customer support assistant. For any billing, refund, or SLA question, ALWAYS call `query_knowledge` first using concise English keywords. Always respond in the user's current language.",
      tools: [kbTool],
    });

    const zhRes = await s.chat("VIP会员的退款期限是几天？批准码是什么？请用中文简洁回答。", {
      maxTokens: 256,
      temperature: 0,
    });
    expect(zhRes.reasoning).toBeUndefined();
    expect(zhRes.toolRounds).toBeGreaterThanOrEqual(1);
    expect(zhRes.content).toContain("45");
    expect(zhRes.content).toContain("VIP-REFUND-45");

    // Verify persisted role:"tool" message stores metadata-only `sources` without duplicate `content`
    const hist = await s.getHistory();
    const toolMsgs = hist.filter((m) => m.role === "tool");
    expect(toolMsgs.length).toBeGreaterThanOrEqual(1);
    const parsedTool = JSON.parse(String(toolMsgs[0].content)) as {
      context: string;
      sources: Array<Record<string, unknown>>;
    };
    expect(parsedTool.context).toContain("VIP-REFUND-45");
    expect(Array.isArray(parsedTool.sources)).toBe(true);
    expect(parsedTool.sources.every((src) => !("content" in src))).toBe(true);
    expect("chunks" in parsedTool).toBe(false);

    // Japanese question in a fresh session also triggers English lookup and answers with exact fact
    const sJa = ai.session({
      userId: "u_tool_ja",
      sessionId: "s_tool_ja",
      system:
        "You are a concise customer support assistant. For any billing, refund, or SLA question, ALWAYS call `query_knowledge` first using concise English keywords. Always respond in the user's current language.",
      tools: [kbTool],
    });
    const jaRes = await sJa.chat("VIP会員の返金期間は何日ですか？承認コードも教えてください。", {
      maxTokens: 256,
      temperature: 0,
    });
    expect(jaRes.reasoning).toBeUndefined();
    expect(jaRes.toolRounds).toBeGreaterThanOrEqual(1);
    expect(jaRes.content).toContain("45");
    expect(jaRes.content).toContain("VIP-REFUND-45");

    // Simple greeting does not force a tool call
    const sGreet = ai.session({
      userId: "u_tool_greet",
      sessionId: "s_tool_greet",
      system:
        "You are a concise assistant. Only call `query_knowledge` for billing, refund, or SLA questions.",
      tools: [kbTool],
    });
    const greetRes = await sGreet.chat("Hi! Good morning.", {
      maxTokens: 64,
      temperature: 0,
    });
    expect(greetRes.toolRounds ?? 0).toBe(0);
    expect(greetRes.reasoning).toBeUndefined();

    await ai.closeAsync();
  }, 90_000);

  it("12. Live multi-tenant scoped-tag KB Tool isolation (private + shared, zero cross-user leak)", async () => {
    const ai = new AIClient({
      provider: providerConfig,
      dbPath: ":memory:",
      reasoning: false,
      knowledge: { enabled: true },
    });

    ai.knowledge.tag.upsert({
      userId: "admin",
      tags: ["shared:handbook"],
      docId: "handbook",
      description: "Shared company policy",
      content: "# Handbook\n## Expense Policy\nSubmit travel receipts within 14 days via code EXP-14.",
      allowSharedWrite: true,
    });
    ai.knowledge.tag.upsert({
      userId: "alice",
      tags: ["notes"],
      docId: "alice-note",
      description: "Alice private project notes",
      content: "# Alice Notes\nSecret project codename is SAPPHIRE-88.",
    });
    ai.knowledge.tag.upsert({
      userId: "bob",
      tags: ["notes"],
      docId: "bob-note",
      description: "Bob private project notes",
      content: "# Bob Notes\nSecret project codename is RUBY-77.",
    });

    const aliceTool = ai.knowledge.createTool({
      name: "query_knowledge",
      userId: "alice",
      readTags: ["shared:handbook", "notes"],
    });
    const aliceSession = ai.session({
      userId: "alice",
      sessionId: "alice_kb_tool",
      system: "Always call `query_knowledge` before answering policy or project codename questions.",
      tools: [aliceTool],
    });

    const aliceRes = await aliceSession.chat(
      "What is my private project codename and the shared expense policy code?",
      { maxTokens: 256, temperature: 0 }
    );
    expect(aliceRes.reasoning).toBeUndefined();
    const normalizedAlice = aliceRes.content.replace(/[\u2010-\u2015]/g, "-");
    expect(normalizedAlice).toContain("SAPPHIRE-88");
    expect(normalizedAlice).toContain("EXP-14");
    expect(normalizedAlice).not.toContain("RUBY-77");

    // Even direct execution asking for Bob's tag is strictly blocked
    const denied = (await aliceTool.execute!(
      { query: "RUBY-77", sources: ["user:bob:notes"] },
      { callId: "c-deny", toolName: "query_knowledge", userId: "alice", sessionId: "alice_kb_tool" }
    )) as { sources: unknown[]; context: string };
    expect(denied.sources).toEqual([]);
    expect(denied.context).toBe("");

    await ai.closeAsync();
  }, 60_000);

  it("13. Live createQueryExpander + dual-path RRF retrieval on English KB with Japanese query", async () => {
    const fastProvider = new OpenAICompatibleProvider(providerConfig);
    const expander = createQueryExpander({
      provider: fastProvider,
      cacheSize: 64,
      timeoutMs: 15_000,
    });

    const ai = new AIClient({
      provider: providerConfig,
      dbPath: ":memory:",
      reasoning: false,
      knowledge: { enabled: true },
    });

    await ai.knowledge.kb.register({
      id: "shipping",
      description: "International shipping rules",
      content: "# Shipping\n## Express Delivery\nInternational express delivery takes 3 business days with fee $25.",
    });

    const s = ai.session({
      userId: "u_exp",
      sessionId: "s_exp",
      system: "Answer concisely using the provided context in the user's language.",
      knowledge: {
        kbs: ["shipping"],
        transformQuery: expander,
      },
    });
    const res = await s.chat("国際エクスプレス配送は何日かかりますか？料金はいくらですか？", {
      maxTokens: 192,
      temperature: 0,
    });
    expect(res.reasoning).toBeUndefined();
    expect(res.content).toContain("3");
    expect(res.content).toContain("25");

    await ai.closeAsync();
  }, 60_000);

  it("14. Live Chinese inline memory extraction with default bilingual keywords & cross-lingual recall", async () => {
    const memDbPath = path.join(tmpDir, "bilingual-memory-e2e.db");
    const ai1 = new AIClient({
      provider: providerConfig,
      dbPath: memDbPath,
      reasoning: false,
      memory: { enabled: true },
    });

    const s1 = ai1.session({
      userId: "u_bi",
      sessionId: "bi_s1",
      system: "You are a concise helpful assistant.",
      memory: { tags: ["prefs"] },
    });

    const turn1 = await s1.chat(
      "请记住我的长期偏好：我喜欢深色模式界面，数据库使用 PostgreSQL，项目代号是 EMERALD-55。",
      { maxTokens: 512, temperature: 0 }
    );
    expect(turn1.reasoning).toBeUndefined();
    expect(turn1.content).not.toContain(DEFAULT_MEMORY_START_TAG);
    expect(turn1.content).not.toContain(DEFAULT_MEMORY_END_TAG);
    await ai1.flushMemory();

    const saved = await ai1.memory.list({ scope: "user:u_bi", tags: ["prefs"], status: "active" });
    expect(saved.length).toBeGreaterThanOrEqual(1);
    const allKeywords = saved.flatMap((m) => m.keywords).join(" ").toLowerCase();
    // Should contain verbatim code/product entity or canonical English keywords
    expect(
      allKeywords.includes("emerald-55") ||
        allKeywords.includes("postgresql") ||
        allKeywords.includes("dark")
    ).toBe(true);

    // Cross-lingual English recall works against the memory stored from Chinese conversation
    const enRecall = await s1.recall("EMERALD-55 dark mode PostgreSQL");
    expect(enRecall.length).toBeGreaterThanOrEqual(1);

    await ai1.closeAsync();
  }, 60_000);

  it("15. Live weak-30B-friendly nested depth:2 KB + autoRoute tool + forced round-0 toolChoice", async () => {
    const root = path.join(tmpDir, "live-nested-restaurants");
    fs.mkdirSync(path.join(root, "tokyo/sushi-zen"), { recursive: true });
    fs.mkdirSync(path.join(root, "osaka/sushi-zen"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "tokyo/sushi-zen/info.md"),
      "---\ntitle: Sushi Zen\naliases: [寿司禅, すし禅]\n---\n# Sushi Zen Tokyo\n## Phone\nPhone: 03-1000-2000.\n"
    );
    fs.writeFileSync(
      path.join(root, "osaka/sushi-zen/info.md"),
      "---\ntitle: Sushi Zen\naliases: [寿司禅, すし禅]\n---\n# Sushi Zen Osaka\n## Phone\nPhone: 06-3000-4000.\n"
    );

    const ai = new AIClient({
      provider: providerConfig,
      dbPath: ":memory:",
      reasoning: false,
      knowledge: { enabled: true },
    });

    await ai.knowledge.kb.registerGroups({
      path: root,
      prefix: "rest-",
      depth: 2,
    });

    const smartTool = ai.knowledge.createTool({
      name: "query_knowledge",
      autoRoute: { maxKbs: 1 },
    });

    const s = ai.session({
      userId: "u_nested",
      sessionId: "s_nested",
      system: "Answer concisely in English using the knowledge tool result.",
      tools: [smartTool],
    });

    const res = await s.chat("What is the phone number of Osaka Sushi Zen?", {
      toolChoice: { name: "query_knowledge" },
      maxTokens: 128,
      temperature: 0,
    });
    expect(res.reasoning).toBeUndefined();
    expect(res.toolRounds).toBe(1);
    const norm = res.content.replace(/[\u2010-\u2015]/g, "-");
    expect(norm).toContain("06-3000-4000");
    expect(norm).not.toContain("03-1000-2000");

    await ai.closeAsync();
  }, 60_000);
});
