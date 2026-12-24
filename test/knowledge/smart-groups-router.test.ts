import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AIClient,
  SQLiteStorage,
  createCrossLingualPreset,
  extractMarkdownMetadata,
  type IProvider,
} from "../../src/index.js";

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf-8");
}

describe("Smart Knowledge Groups, Entity Routing & Cross-Lingual Preset", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-session-groups-"));
  });

  afterEach(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extractMarkdownMetadata parses frontmatter lists, inline arrays, and H1/paragraph fallbacks", () => {
    const fm = extractMarkdownMetadata([
      "---",
      'title: "Sushi Zen"',
      "description: Authentic Edo-mae sushi in Ginza",
      "aliases:",
      "  - 寿司禅",
      "  - すし禅",
      "---",
      "# Ignored Heading",
      "Body paragraph.",
    ].join("\n"));
    expect(fm.title).toBe("Sushi Zen");
    expect(fm.description).toBe("Authentic Edo-mae sushi in Ginza");
    expect(fm.aliases).toEqual(["寿司禅", "すし禅"]);

    const inline = extractMarkdownMetadata([
      "---",
      "title: Ramen Ichiran",
      'aliases: ["一兰拉面", "一蘭"]',
      "---",
      "# Ramen Ichiran",
    ].join("\n"));
    expect(inline.aliases).toEqual(["一兰拉面", "一蘭"]);

    const fallback = extractMarkdownMetadata([
      "```md",
      "# Not a title",
      "```",
      "# Taco Fiesta",
      "",
      "Authentic street tacos open until midnight every day.",
    ].join("\n"));
    expect(fallback.title).toBe("Taco Fiesta");
    expect(fallback.description).toContain("Authentic street tacos");
    expect(fallback.aliases).toEqual([]);
  });

  it("registers subdirectories & standalone markdown files as isolated KBs and prunes deleted groups", async () => {
    const root = path.join(tmpDir, "restaurants");
    writeFile(
      path.join(root, "sushi-zen/info.md"),
      [
        "---",
        "title: Sushi Zen",
        "description: Traditional omakase sushi restaurant",
        "aliases: [寿司禅, すし禅]",
        "---",
        "# Sushi Zen",
        "## Phone",
        "Phone: 03-1111-2222",
      ].join("\n")
    );
    writeFile(
      path.join(root, "sushi-zen/menu.md"),
      "# Sushi Zen Menu\n## Lunch\nOmakase lunch set is $80."
    );
    writeFile(
      path.join(root, "ramen-ichiran.md"),
      [
        "---",
        "title: Ramen Ichiran",
        "description: Tonkotsu ramen house",
        "aliases: [一兰拉面, 一蘭]",
        "---",
        "# Ramen Ichiran",
        "## Phone",
        "Phone: 03-9999-8888",
        "## Menu",
        "Classic Tonkotsu ramen is $18.",
      ].join("\n")
    );
    // Empty directory should be ignored gracefully
    fs.mkdirSync(path.join(root, "empty-folder"), { recursive: true });

    const ai = new AIClient({
      provider: {
        protocol: "openai",
        chat: async () => ({ role: "assistant", content: "ok" }),
        chatStream: async () => (async function* () {})(),
      },
      dbPath: ":memory:",
      knowledge: { enabled: true },
    });

    const res1 = await ai.knowledge.kb.registerGroups({
      path: root,
      prefix: "rest-",
      layout: "auto",
    });
    expect(res1.totalGroups).toBe(2);
    expect(res1.addedKbs.sort()).toEqual(["rest-ramen-ichiran", "rest-sushi-zen"]);
    expect(res1.removedKbs).toEqual([]);

    const sushiSrc = ai.knowledge.kb.getSource("rest-sushi-zen");
    expect(sushiSrc?.title).toBe("Sushi Zen");
    expect(sushiSrc?.description).toContain("寿司禅");

    // Layout "files" only picks top-level files
    const filesOnly = await ai.knowledge.kb.registerGroups({
      path: root,
      prefix: "file-",
      layout: "files",
    });
    expect(filesOnly.addedKbs).toEqual(["file-ramen-ichiran"]);

    // Deleting sushi-zen folder prunes rest-sushi-zen automatically
    fs.rmSync(path.join(root, "sushi-zen"), { recursive: true, force: true });
    const res2 = await ai.knowledge.kb.registerGroups({
      path: root,
      prefix: "rest-",
      layout: "auto",
      pruneDeleted: true,
    });
    expect(res2.removedKbs).toEqual(["rest-sushi-zen"]);
    expect(ai.knowledge.kb.getSource("rest-sushi-zen")).toBeNull();
    expect(ai.knowledge.kb.getSource("rest-ramen-ichiran")).not.toBeNull();

    await ai.closeAsync();
  });

  it("routes multi-restaurant queries cleanly without cross-entity bleed and keeps follow-up context", async () => {
    const root = path.join(tmpDir, "stores");
    writeFile(
      path.join(root, "sushi-zen.md"),
      [
        "---",
        "title: Sushi Zen",
        "aliases: [寿司禅, すし禅]",
        "---",
        "# Sushi Zen",
        "## Phone",
        "Call 03-1111-2222.",
        "## Menu",
        "Lunch Omakase costs $80.",
      ].join("\n")
    );
    writeFile(
      path.join(root, "ramen-ichiran.md"),
      [
        "---",
        "title: Ramen Ichiran",
        "aliases: [一兰拉面, 一蘭]",
        "---",
        "# Ramen Ichiran",
        "## Phone",
        "Call 03-9999-8888.",
        "## Menu",
        "Tonkotsu Ramen costs $18.",
      ].join("\n")
    );

    const seenSystems: string[] = [];
    const mockProvider: IProvider = {
      protocol: "openai",
      chat: async (req) => {
        seenSystems.push(req.system ?? "");
        return { role: "assistant", content: "ok" };
      },
      chatStream: async () => (async function* () {})(),
    };

    const ai = new AIClient({
      provider: mockProvider,
      storage: new SQLiteStorage({ dbPath: ":memory:" }),
      ...createCrossLingualPreset({
        glossary: { "電話": "phone", "电话": "phone", "メニュー": "menu", "菜单": "menu" },
      }),
    });

    await ai.knowledge.kb.registerGroups({ path: root, prefix: "rest-" });

    // Direct route by Japanese alias
    const rJa = await ai.knowledge.kb.route({ query: "すし禅の電話は？" });
    expect(rJa.kbs).toEqual(["rest-sushi-zen"]);

    // Generic query with no entity returns [] by default (NO cross-restaurant spam!)
    const rGeneric = await ai.knowledge.kb.route({ query: "菜单和电话是多少？" });
    expect(rGeneric.kbs).toEqual([]);

    // Optional LLM tie-breaker works and fails open
    const rLlm = await ai.knowledge.kb.route({
      query: "Where can I eat noodle soup?",
      routerProvider: {
        protocol: "openai",
        chat: async () => ({ role: "assistant", content: '["rest-ramen-ichiran"]' }),
        chatStream: async () => (async function* () {})(),
      },
    });
    expect(rLlm.kbs).toEqual(["rest-ramen-ichiran"]);

    // End-to-end Session autoRoute: turn 1 names Sushi Zen (alias), turn 2 follow-up asks only "电话是多少？"
    const s = ai.session({
      userId: "u1",
      sessionId: "multi-rest",
      system: "Answer concisely.",
      knowledge: { autoRoute: true },
    });

    await s.chat("寿司禅的菜单有什么？");
    expect(seenSystems[0]).toContain("Lunch Omakase");
    expect(seenSystems[0]).not.toContain("Tonkotsu Ramen");
    expect(seenSystems[0]).not.toContain("03-9999-8888");

    await s.chat("那电话是多少？");
    expect(seenSystems[1]).toContain("03-1111-2222");
    expect(seenSystems[1]).not.toContain("03-9999-8888");

    // Fresh session asking generic question without naming a restaurant injects 0 restaurants
    const sFresh = ai.session({
      userId: "u2",
      sessionId: "no-entity",
      system: "Ask which restaurant the user means.",
      knowledge: { autoRoute: true },
    });
    await sFresh.chat("你好，菜单是什么？");
    expect(seenSystems[2]).not.toContain("03-1111-2222");
    expect(seenSystems[2]).not.toContain("03-9999-8888");

    // Preset also enables memory with cross-lingual retrieval config
    expect(ai.memory.config.extractLanguage).toBe("auto");
    expect(typeof ai.memory.config.retrieval?.transformQuery).toBe("function");

    await ai.closeAsync();
  });

  it("supports depth:2 nested directories, group-aware routing, autoRoute tool, and round-0-only forced toolChoice", async () => {
    const nested = path.join(tmpDir, "chains");
    writeFile(
      path.join(nested, "tokyo/sushi-zen/info.md"),
      [
        "---",
        "title: Sushi Zen",
        "aliases: [寿司禅]",
        "---",
        "# Sushi Zen Tokyo",
        "## Phone",
        "Tokyo phone: 03-1000-2000",
      ].join("\n")
    );
    writeFile(
      path.join(nested, "osaka/sushi-zen/info.md"),
      [
        "---",
        "title: Sushi Zen",
        "aliases: [寿司禅]",
        "---",
        "# Sushi Zen Osaka",
        "## Phone",
        "Osaka phone: 06-3000-4000",
      ].join("\n")
    );

    const flatFiles = path.join(tmpDir, "nested-files");
    writeFile(path.join(flatFiles, "tokyo/ramen.md"), "# Tokyo Ramen\nPrice: $12.");

    const seenToolChoices: unknown[] = [];
    const seenToolResults: string[] = [];
    let callIdx = 0;
    const provider: IProvider = {
      protocol: "openai",
      chat: async (req) => {
        callIdx++;
        seenToolChoices.push(req.toolChoice);
        if (callIdx === 1) {
          // Verify tool definition stays compact (no giant `sources` enum when autoRoute is true)
          const params = (req.tools?.[0]?.parameters ?? {}) as { properties?: Record<string, unknown> };
          expect(params.properties?.sources).toBeUndefined();
          return {
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "tc1", name: "query_knowledge", arguments: { query: "osaka sushi zen phone" } },
            ],
          };
        }
        const toolMsg = req.messages.find((m) => m.role === "tool");
        if (toolMsg) seenToolResults.push(String(toolMsg.content));
        return { role: "assistant", content: "06-3000-4000" };
      },
      chatStream: async () => (async function* () {})(),
    };

    const ai = new AIClient({
      provider,
      dbPath: ":memory:",
      knowledge: { enabled: true },
    });

    const grp = await ai.knowledge.kb.registerGroups({
      path: nested,
      prefix: "rest-",
      depth: 2,
    });
    expect(grp.addedKbs.sort()).toEqual(["rest-osaka-sushi-zen", "rest-tokyo-sushi-zen"]);
    expect(ai.knowledge.kb.getSource("rest-tokyo-sushi-zen")?.description).toContain("[group: tokyo]");

    const fileGrp = await ai.knowledge.kb.registerGroups({
      path: flatFiles,
      prefix: "f-",
      layout: "files",
      depth: 2,
    });
    expect(fileGrp.addedKbs).toEqual(["f-tokyo-ramen"]);

    // Group-aware routing distinguishes Tokyo vs Osaka branches with the same title
    const rTokyo = await ai.knowledge.kb.route({ query: "tokyo 寿司禅 phone", maxKbs: 1 });
    expect(rTokyo.kbs).toEqual(["rest-tokyo-sushi-zen"]);
    const rOsaka = await ai.knowledge.kb.route({ query: "osaka 寿司禅 phone", maxKbs: 1 });
    expect(rOsaka.kbs).toEqual(["rest-osaka-sushi-zen"]);

    // Smart autoRoute tool + round-0-only forced toolChoice (never loops infinitely on round 2)
    const smartTool = ai.knowledge.createTool({
      name: "query_knowledge",
      autoRoute: { maxKbs: 1 },
    });
    const s = ai.session({
      userId: "u1",
      sessionId: "nested-tool",
      tools: [smartTool],
    });
    const res = await s.chat("osaka sushi zen phone?", {
      toolChoice: { name: "query_knowledge" },
    });
    expect(res.content).toContain("06-3000-4000");
    expect(seenToolChoices).toEqual([{ name: "query_knowledge" }, "auto"]);
    expect(seenToolResults[0]).toContain("06-3000-4000");
    expect(seenToolResults[0]).not.toContain("03-1000-2000");

    await ai.closeAsync();
  });

  it("retries round 0 ONCE forcing the read-only knowledge tool when a model prematurely refuses", async () => {
    const seenChoices: unknown[] = [];
    let callNum = 0;
    const provider: IProvider = {
      protocol: "openai",
      chat: async (req) => {
        callNum++;
        seenChoices.push(req.toolChoice);
        if (callNum === 1) {
          return {
            role: "assistant",
            content: "I'm not able to look up your private project codename directly.",
          };
        }
        if (callNum === 2) {
          return {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "tc-retry", name: "query_knowledge", arguments: { query: "codename" } }],
          };
        }
        return { role: "assistant", content: "Your codename is SAPPHIRE-88." };
      },
      chatStream: async () => (async function* () {})(),
    };

    const ai = new AIClient({
      provider,
      dbPath: ":memory:",
      knowledge: { enabled: true },
    });
    ai.knowledge.tag.upsert({
      userId: "alice",
      tags: ["notes"],
      docId: "secret",
      content: "# Secret\nProject codename is SAPPHIRE-88.",
    });

    const kbTool = ai.knowledge.createTool({
      name: "query_knowledge",
      userId: "alice",
      readTags: ["notes"],
    });
    const s = ai.session({ userId: "alice", sessionId: "refusal-retry", tools: [kbTool] });
    const res = await s.chat("What is my project codename?");
    expect(res.content).toContain("SAPPHIRE-88");
    expect(seenChoices).toEqual([undefined, { name: "query_knowledge" }, "auto"]);

    // History should NOT persist the discarded premature refusal
    const hist = await s.getHistory();
    expect(hist.some((m) => String(m.content).includes("not able to look up"))).toBe(false);

    // Greetings never trigger refusal retry
    let greetCalls = 0;
    const greetAi = new AIClient({
      provider: {
        protocol: "openai",
        chat: async () => {
          greetCalls++;
          return { role: "assistant", content: "Good morning! How can I help you today?" };
        },
        chatStream: async () => (async function* () {})(),
      },
      dbPath: ":memory:",
      knowledge: { enabled: true },
    });
    const greetSession = greetAi.session({ userId: "alice", sessionId: "greet", tools: [kbTool] });
    await greetSession.chat("Hi! Good morning.");
    expect(greetCalls).toBe(1);

    await ai.closeAsync();
    await greetAi.closeAsync();
  });

  it("uses transformQuery as a once-only routing fallback when autoRoute tool receives an untranslated query", async () => {
    const nested = path.join(tmpDir, "ramen-shops");
    writeFile(path.join(nested, "tokyo/ichiran/info.md"), "# Ichiran Tokyo\n## Hours\nOpen 24 hours.");
    writeFile(path.join(nested, "osaka/ichiran/info.md"), "# Ichiran Osaka\n## Hours\nOpen 11:00 to 23:00.");

    let transformCalls = 0;
    const ai = new AIClient({
      provider: {
        protocol: "openai",
        chat: async () => ({ role: "assistant", content: "ok" }),
        chatStream: async () => (async function* () {})(),
      },
      dbPath: ":memory:",
      knowledge: {
        enabled: true,
        transformQuery: (q) => {
          transformCalls++;
          return q.replace("東京", "tokyo").replace("大阪", "osaka").replace("営業時間", "hours");
        },
      },
    });

    await ai.knowledge.kb.registerGroups({ path: nested, prefix: "shop-", depth: 2 });
    const tool = ai.knowledge.createTool({
      name: "query_knowledge",
      autoRoute: { maxKbs: 1 },
    });

    // Untranslated Japanese query misses raw group name "tokyo" -> fallback calls transformQuery ONCE and reuses result
    const resJa = (await tool.execute!(
      { query: "東京 ichiran 営業時間" },
      { callId: "c-ja-1", toolName: "query_knowledge", userId: "u1", sessionId: "s1" }
    )) as {
      matchedKbs: string[];
      context: string;
    };
    expect(resJa.matchedKbs).toEqual(["shop-tokyo-ichiran"]);
    expect(resJa.context).toContain("Open 24 hours");
    expect(transformCalls).toBe(1);

    // Already-English query from model hits immediately without extra routing fallback call
    const resEn = (await tool.execute!(
      { query: "osaka ichiran hours" },
      { callId: "c-en-1", toolName: "query_knowledge", userId: "u1", sessionId: "s1" }
    )) as {
      matchedKbs: string[];
      context: string;
    };
    expect(resEn.matchedKbs).toEqual(["shop-osaka-ichiran"]);
    expect(resEn.context).toContain("11:00 to 23:00");
    expect(transformCalls).toBe(2); // only buildContext's search call, 0 fallback routing calls

    await ai.closeAsync();
  });
});
