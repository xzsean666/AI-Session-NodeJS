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
  parseScopedTag,
} from "../dist/index.mjs";

function parseEnv(filePath: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing env file: ${filePath}`);
  }
  const content = fs.readFileSync(filePath, "utf-8");
  for (const line of content.split(/\r?\n/)) {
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

function assert(cond: unknown, msg: string): void {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

interface TestResult {
  name: string;
  passed: boolean;
  ms: number;
  detail?: string;
}

const results: TestResult[] = [];

async function runCase(name: string, fn: () => Promise<string | void>): Promise<void> {
  const t0 = Date.now();
  process.stdout.write(`\n[RUN] ${name} ... `);
  try {
    const detail = await fn();
    const ms = Date.now() - t0;
    results.push({ name, passed: true, ms, detail: detail ?? undefined });
    console.log(`PASS (${ms}ms)${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ name, passed: false, ms, detail: msg });
    console.log(`FAIL (${ms}ms) — ${msg}`);
  }
}

async function main() {
  const envPath = path.resolve(process.cwd(), ".env.nvidia");
  const env = parseEnv(envPath);
  const apiKey = env.AI_API_KEY || env.OPENAI_API_KEY;
  const baseUrl = env.AI_BASE_URL || "https://integrate.api.nvidia.com/v1";
  const model = env.AI_MODEL || "nvidia/nemotron-3.5-lightning-30b-a3b";

  assert(apiKey, "AI_API_KEY is required in .env.nvidia");

  console.log("==============================================================");
  console.log("AI-Session-NodeJS Live E2E Suite");
  console.log(`Endpoint : ${baseUrl}`);
  console.log(`Model    : ${model}`);
  console.log(`Key      : ${apiKey.slice(0, 10)}...${apiKey.slice(-4)}`);
  console.log("==============================================================");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-session-live-e2e-"));
  const sharedDbPath = path.join(tmpDir, "e2e-main.db");
  const restartDbPath = path.join(tmpDir, "e2e-restart.db");
  const compactDbPath = path.join(tmpDir, "e2e-compact.db");

  const providerConfig = {
    protocol: "openai" as const,
    baseUrl,
    apiKey,
    model,
    reasoning: false as const,
  };

  try {
    // 1. ResponseCache + CachedStorage + target preservation
    await runCase("1. ResponseCache + CachedStorage + noCache bypass", async () => {
      const ai = new AIClient({
        provider: {
          ...providerConfig,
          loadBalance: { strategy: "round-robin", sessionAffinity: true },
        },
        dbPath: ":memory:",
        cache: true,
        storageCache: true,
      });

      const prompt = "Reply with ONLY the word PONG.";
      const s1 = ai.session({ userId: "cache_u1", sessionId: "cache_s1" });
      const t0 = Date.now();
      const r1 = await s1.chat(prompt, { maxTokens: 1024, temperature: 0 });
      const d1 = Date.now() - t0;
      assert(r1.content.trim().includes("PONG"), `First response must be PONG, got "${r1.content}"`);
      assert(!r1.cached, "First response must NOT be cached");
      assert(r1.target?.baseUrl === baseUrl, "First response should include target");

      const s2 = ai.session({ userId: "cache_u2", sessionId: "cache_s2" });
      const t1 = Date.now();
      const r2 = await s2.chat(prompt, { maxTokens: 1024, temperature: 0 });
      const d2 = Date.now() - t1;
      assert(r2.cached === true, "Second identical response MUST hit cache");
      assert(r2.target?.baseUrl === baseUrl, "Cached hit MUST preserve target metadata (TASK-021)");

      const s3 = ai.session({ userId: "cache_u3", sessionId: "cache_s3" });
      const r3 = await s3.chat(prompt, {
        maxTokens: 1024,
        temperature: 0,
        customOptions: { noCache: true },
      });
      assert(!r3.cached, "noCache: true must bypass cache");

      // Stream cache miss -> hit
      const streamPrompt = "Reply with ONLY the number 42.";
      const st1 = await ai.session({ userId: "sc1", sessionId: "sc1" }).stream(streamPrompt, {
        maxTokens: 1024,
        temperature: 0,
      });
      const stText1 = await st1.text();
      assert(stText1.trim().includes("42"), `First stream text must include 42, got "${stText1}"`);

      let sawCached = false;
      for await (const ch of await ai.session({ userId: "sc2", sessionId: "sc2" }).chatStream(streamPrompt, {
        maxTokens: 1024,
        temperature: 0,
      })) {
        if ((ch.raw as any)?.cached) sawCached = true;
      }
      assert(sawCached, "Second identical stream MUST replay from cache");

      await ai.closeAsync();
      return `miss=${d1}ms, hit=${d2}ms, text="${r1.content.trim().slice(0, 30)}"`;
    });

    // 2. Basic multi-turn + SQLite persistence + loadSession + session pinning
    await runCase("2. Multi-turn SQLite persistence & Session Pinning", async () => {
      const lb = new LoadBalancedProvider({
        protocol: "openai",
        model,
        targets: [
          { baseUrl, apiKey, model },
          { baseUrl, apiKey, model },
        ],
        strategy: "round-robin",
        sessionAffinity: true,
      });

      const ai = new AIClient({ provider: lb, dbPath: sharedDbPath });
      const s = ai.session({ userId: "u_e2e", sessionId: "s_persist" });

      const r1 = await s.chat("My codename is FALCON-77. Reply OK.", { maxTokens: 1024, temperature: 0 });
      const pin1 = s.getPinnedTargetInfo();
      assert(pin1 && pin1.index !== undefined, "Session should be pinned to a target");

      const r2 = await s.chat("What is my codename? Reply with just the codename.", {
        maxTokens: 1024,
        temperature: 0,
      });
      const pin2 = s.getPinnedTargetInfo();
      assert(pin2?.index === pin1?.index, "Subsequent turn must stay pinned to the same target");
      assert(r2.content.toUpperCase().includes("FALCON-77"), `Expected FALCON-77 in "${r2.content}"`);

      await ai.closeAsync();

      // Reopen fresh client from same SQLite DB
      const ai2 = new AIClient({ provider: providerConfig, dbPath: sharedDbPath });
      const loaded = await ai2.loadSession("u_e2e", "s_persist");
      assert(loaded !== null, "loadSession must find persisted session");
      const history = await loaded!.getHistory();
      assert(history.length === 4, `Expected 4 history messages, got ${history.length}`);
      assert((await loaded!.getPinnedTargetInfo())?.index === pin1?.index, "pinnedTarget must survive restart");

      await ai2.closeAsync();
      return `pinned=#${pin1?.index}, reply="${r1.content.trim().slice(0, 20)}" / "${r2.content.trim().slice(0, 30)}"`;
    });

    // 3. Streaming via SessionStream wrapper (.text(), .onText(), .reasoning())
    await runCase("3. Streaming SessionStream DX (.text/.reasoning)", async () => {
      const ai = new AIClient({ provider: providerConfig, dbPath: ":memory:" });
      const s = ai.session({ userId: "u_stream", sessionId: "s_stream" });

      const stream = await s.stream("Name 3 programming languages separated by commas.", {
        maxTokens: 1024,
        temperature: 0,
      });
      let chunks = 0;
      let reasoningChunks = 0;
      stream.onText(() => {
        chunks++;
      });
      stream.onReasoning(() => {
        reasoningChunks++;
      });
      const text = await stream.text();
      assert(text.trim().length > 0, "Stream output must be non-empty");
      assert(chunks > 0, "Expected at least one streamed text chunk");
      const history = await s.getHistory();
      assert(history.length === 2, "Stream turn must be persisted to history");

      await ai.closeAsync();
      return `chunks=${chunks}, reasoningChunks=${reasoningChunks}, out="${text.trim().replace(/\s+/g, " ").slice(0, 60)}"`;
    });

    // 4. Knowledge Base RAG (docs-sample + FTS5 BM25)
    await runCase("4. Knowledge Base RAG (examples/docs-sample + FTS5 BM25)", async () => {
      const docsPath = path.resolve(process.cwd(), "examples/docs-sample");
      assert(fs.existsSync(docsPath), "examples/docs-sample must exist");

      const ai = new AIClient({ provider: providerConfig, dbPath: ":memory:" });
      const s = ai.session({
        userId: "u_rag",
        sessionId: "s_rag",
        system: {
          prompt: "You are a concise architect. Answer strictly based on the provided docs.",
          path: docsPath,
          mode: "rag",
          maxKnowledgeTokens: 2000,
        },
      });
      const km = s.getKnowledgeManager();
      assert(km !== undefined, "KnowledgeManager should be attached");

      const r = await s.chat("Summarize the key architecture or business rules mentioned in the docs in 1-2 short sentences.", {
        maxTokens: 1536,
        temperature: 0,
      });
      assert(r.content.trim().length > 10, "RAG response must be informative");

      await ai.closeAsync();
      return `reply="${r.content.trim().replace(/\s+/g, " ").slice(0, 80)}"`;
    });

    // 5. Context Compaction (live LLM summarization)
    await runCase("5. Automatic Context Compaction", async () => {
      const ai = new AIClient({
        provider: providerConfig,
        dbPath: compactDbPath,
        contextOptions: {
          maxContextTokens: 400,
          compactThresholdTokens: 160,
          keepRecentMessages: 2,
          autoCompact: true,
        },
      });

      const s = ai.session({
        userId: "u_compact",
        sessionId: "s_compact",
        system: "Reply briefly in one sentence.",
      });

      await s.chat("First fact: my favorite database engine is PostgreSQL 17 with pgvector for semantic search and transactional integrity.", {
        maxTokens: 1024,
        temperature: 0,
      });
      await s.chat("Second fact: our deployment cluster runs on Kubernetes in Tokyo ap-northeast-1 with three availability zones and automated rolling updates.", {
        maxTokens: 1024,
        temperature: 0,
      });
      const r3 = await s.chat("Third fact: our primary backend language is TypeScript running on Node.js 24 with strict mode enabled everywhere.", {
        maxTokens: 1024,
        temperature: 0,
      });

      const summary = await s.getSummary();
      const history = await s.getHistory();
      assert(history.length === 6, `Full history must remain intact (6 msgs), got ${history.length}`);
      assert(r3.compacted === true || Boolean(summary), "Expected compaction to trigger and produce summary");

      await ai.closeAsync();
      return `history=${history.length}, compacted=${Boolean(r3.compacted)}, summaryLen=${summary?.length ?? 0}`;
    });

    // 6. Persistent Memory: Non-streaming + Streaming Inline Zero-Leak + Cross-Session + Restart
    await runCase("6. Persistent Memory inline extraction (chat + stream + zero leak + restart)", async () => {
      const extractedEvents: Array<{ skipped: boolean; reason?: string; summary?: string }> = [];
      const retrievedCounts: number[] = [];
      const memoryErrors: Array<{ stage: string; detail?: string }> = [];

      const ai1 = new AIClient({
        provider: providerConfig,
        dbPath: restartDbPath,
        cache: true,
        memory: {
          enabled: true,
          retention: { enableConflictResolution: true },
          hooks: {
            onMemoryExtracted: (e: any) => {
              extractedEvents.push({
                skipped: e.skipped,
                reason: e.reason,
                summary: e.candidate?.summary,
              });
            },
            onMemoryRetrieved: (e: any) => {
              retrievedCounts.push(e.memories.length);
            },
            onMemoryError: (e: any) => {
              memoryErrors.push({ stage: e.stage, detail: e.detail });
            },
          },
        },
      });

      // Turn 1: non-streaming inline extraction
      const s1 = ai1.session({
        userId: "u_mem",
        sessionId: "mem_s1",
        system: "You are a concise helpful assistant.",
        memory: {
          tags: ["prefs"],
          customExtractRules: "Always extract user preferences, budget, tech stack, and codenames with clear keywords.",
        },
      });

      const r1 = await s1.chat(
        "Please remember this durable preference: I prefer dark mode UI, use pnpm workspaces with TypeScript strict mode, and my project codename is ORION-99.",
        { maxTokens: 2048, temperature: 0 }
      );
      assert(r1.content.trim().length > 0, "Visible reply must be non-empty");
      assert(!r1.content.includes(DEFAULT_MEMORY_START_TAG), "LEAK: start tag in chat()");
      assert(!r1.content.includes(DEFAULT_MEMORY_END_TAG), "LEAK: end tag in chat()");

      // Turn 2: streaming inline extraction
      const stream = await s1.stream(
        "Also remember this rule: for production releases, always notify the SRE channel before deployment and keep canary rollout at 10%.",
        { maxTokens: 2048, temperature: 0 }
      );
      const streamed = await stream.text();
      assert(streamed.trim().length > 0, "Streamed visible reply must be non-empty");
      assert(!streamed.includes(DEFAULT_MEMORY_START_TAG), "LEAK: start tag in stream()");
      assert(!streamed.includes(DEFAULT_MEMORY_END_TAG), "LEAK: end tag in stream()");

      // Check history & export are clean
      const hist = await s1.getHistory();
      for (const m of hist) {
        assert(!String(m.content).includes(DEFAULT_MEMORY_START_TAG), "LEAK in history");
        assert(!String(m.content).includes("<retrieved_memory_context>"), "ephemeral container leaked into history");
      }
      const mdExp = await s1.export("markdown");
      assert(!mdExp.includes(DEFAULT_MEMORY_START_TAG), "LEAK in export");

      const stats1 = await ai1.memory.getStats("user:u_mem", "prefs");
      assert(stats1.activeMemories >= 1, `Expected live inline extraction to store >=1 memory, got ${stats1.activeMemories}`);
      await ai1.closeAsync();

      // Reopen a brand new AIClient against the SAME SQLite file
      const ai2 = new AIClient({
        provider: providerConfig,
        dbPath: restartDbPath,
        memory: { enabled: true },
      });

      const loaded = await ai2.loadSession("u_mem", "mem_s1");
      assert(loaded !== null, "loadSession should restore session with memoryConfig");
      assert(loaded!.getMemoryManager() !== undefined, "Restored session must have memoryManager attached");

      // Brand-new session sharing the same tag "prefs" must recall persisted facts!
      const s2 = ai2.session({
        userId: "u_mem",
        sessionId: "mem_s2",
        system: "You are a concise helpful assistant. Answer strictly from context if available.",
        memory: ["prefs"],
      });

      const recalled = await s2.recall("ORION-99 dark mode TypeScript");
      assert(recalled.length >= 1, "Expected recalled memory across restart & new session");
      const rCross = await s2.chat(
        "What is my project codename ORION-99 UI dark mode preference and canary percentage?",
        { maxTokens: 1024, temperature: 0 }
      );
      assert(!rCross.content.includes(DEFAULT_MEMORY_START_TAG), "LEAK in cross-session reply");

      await ai2.closeAsync();

      return `stored=${stats1.activeMemories}, extracted=${extractedEvents.filter((e) => !e.skipped && e.summary).length}, errs=${memoryErrors.length}, recalled=${recalled.length}, crossReply="${rCross.content.trim().replace(/\s+/g, " ").slice(0, 80)}"`;
    });

    // 7. Scoped Tags read/write separation & cross-tenant isolation
    await runCase("7. Scoped Tag isolation, read/write separation & allowSharedWrite gate", async () => {
      const ai = new AIClient({ provider: providerConfig, dbPath: ":memory:" });

      // Unauthorized shared write throws
      let deniedShared = false;
      try {
        ai.session({ userId: "alice", sessionId: "bad1", memory: ["shared:sop"] });
      } catch (err) {
        deniedShared = err instanceof InvalidRequestError;
      }
      assert(deniedShared, "Default allowSharedWrite: false must reject shared writes");

      // Cross-tenant access throws
      let deniedCross = false;
      try {
        ai.session({ userId: "bob", sessionId: "bad2", memory: { readTags: ["user:alice:private"] } });
      } catch (err) {
        deniedCross = err instanceof InvalidRequestError;
      }
      assert(deniedCross, "user:bob must be denied access to user:alice:private");

      // Authorized admin seeds shared SOP
      await ai.memory.add({
        userId: "admin",
        tags: ["shared:company-sop"],
        summary: "Company reimbursement requires electronic PDF invoice and manager approval code REIMB-2026.",
        keywords: ["reimbursement", "invoice", "reimb-2026", "approval"],
        kind: "rule",
        importance: 0.95,
        allowSharedWrite: true,
      });

      // Alice writes private memory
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
        maxTokens: 1024,
        temperature: 0,
      });
      assert(aliceReply.content.includes("REIMB-2026"), `Expected REIMB-2026 in "${aliceReply.content}"`);

      // Bob with identical bare tag "finance" sees 0 of Alice's memories
      const bob = ai.session({ userId: "bob", sessionId: "b1", memory: ["finance"] });
      const bobHits = await bob.recall("travel budget 2400 alice");
      assert(bobHits.length === 0, "Cross-tenant isolation violated: Bob saw Alice's memory");

      // Consolidation dry-run + export + pin
      const tags = await ai.memory.listTags("user:alice");
      assert(tags.length === 1 && tags[0].tag === "finance", "Expected user:alice:finance tag");
      const dry = await ai.memory.consolidate({ scope: "user:alice", tag: "finance", dryRun: true });
      assert(dry.dryRun === true, "consolidate dryRun flag mismatch");
      const exported = await ai.memory.export({ scope: "user:alice", format: "markdown" });
      assert(exported.includes("2400"), "Export should include Alice's memory");

      await ai.closeAsync();
      return `sharedRecallOK=true, crossTenantHits=${bobHits.length}`;
    });

    // 8. AsyncMemoryExtractor live secondary-call extraction
    await runCase("8. AsyncMemoryExtractor live secondary call", async () => {
      const extractorProvider = new OpenAICompatibleProvider({
        baseUrl,
        apiKey,
        model,
        reasoning: false,
      });
      const extractor = new AsyncMemoryExtractor({
        provider: extractorProvider,
        model,
        timeoutMs: 15_000,
        maxRetries: 1,
      });

      const res = await extractor.extract({
        userId: "u_async",
        sessionId: "s_async",
        userText: "We decided to migrate our cache layer from Memcached to Redis Cluster 7.2 next Monday.",
        assistantRawText: "Understood, I have noted your migration plan to Redis Cluster 7.2.",
        writeTags: [parseScopedTag("infra", "u_async")],
      });

      assert(res.ok === true, `Async extraction failed: ${res.ok ? "" : res.reason}`);
      if (!res.ok) throw new Error(res.reason);
      assert(!res.skipped, `Expected non-skipped candidate, got skipped (${res.reason})`);
      if (res.skipped) throw new Error("unexpected skip");
      assert(res.candidate.summary.toLowerCase().includes("redis"), `Expected redis in "${res.candidate.summary}"`);

      return `summary="${res.candidate.summary.slice(0, 75)}"`;
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log("\n==============================================================");
  const passed = results.filter((r) => r.passed).length;
  console.log(`SUMMARY: ${passed} / ${results.length} passed`);
  for (const r of results) {
    console.log(`  ${r.passed ? "PASS" : "FAIL"} | ${r.ms}ms | ${r.name}`);
    if (!r.passed && r.detail) {
      console.log(`       -> ${r.detail}`);
    }
  }
  console.log("==============================================================");

  if (passed !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Fatal E2E error:", err);
  process.exit(1);
});
