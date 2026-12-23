import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SQLiteMemoryStorage } from "../../src/storage/sqlite-memory-store.js";
import { MemoryManager } from "../../src/memory/memory-manager.js";
import { nodeMemoryFsMirrorAdapter } from "../../src/memory/fs-mirror.js";
import { parseScopedTag } from "../../src/memory/tag-utils.js";
import { InvalidRequestError } from "../../src/types/errors.js";

describe("MemoryManager", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      if (fs.existsSync(d)) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it("performs L1 dedup, L2 supersede chain, and strict per-scope isolation on ingest", async () => {
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const manager = new MemoryManager(store, {
      retention: { enableConflictResolution: true },
      security: { allowSharedWrite: true },
    });

    // Multi-scope ingest creates separate memory_id per scope
    const created = await manager.ingest({
      summary: "用户偏好浅色主题界面",
      keywords: ["浅色", "主题", "界面"],
      kind: "preference",
      importance: 0.8,
      tags: [parseScopedTag("prefs", "u1"), parseScopedTag("project:crm:ui", "u1")],
      sourceUserId: "u1",
      sourceMsgId: "m1",
    });
    expect(created).toHaveLength(2);
    expect(created[0].id).not.toBe(created[1].id);
    expect(created.map((r) => r.scope).sort()).toEqual(["project:crm", "user:u1"]);

    // Duplicate ingest with same sourceMsgId is idempotent
    const dup = await manager.ingest({
      summary: "用户偏好浅色主题界面",
      keywords: ["浅色", "主题", "界面"],
      kind: "preference",
      importance: 0.8,
      tags: [parseScopedTag("prefs", "u1")],
      sourceUserId: "u1",
      sourceMsgId: "m1",
    });
    expect(dup).toHaveLength(1);
    expect((await manager.list({ scope: "user:u1" }))).toHaveLength(1);

    // L2 supersede in user:u1 only — does NOT touch project:crm!
    const updated = await manager.ingest({
      summary: "用户已改为深色主题界面",
      keywords: ["深色", "主题", "界面"],
      kind: "preference",
      importance: 0.9,
      supersedesHint: "浅色主题界面",
      tags: [parseScopedTag("prefs", "u1")],
      sourceUserId: "u1",
      sourceMsgId: "m2",
    });
    expect(updated[0].supersedesId).toBeTruthy();

    const activeU1 = await manager.list({ scope: "user:u1", status: "active" });
    expect(activeU1).toHaveLength(1);
    expect(activeU1[0].summary).toContain("深色");

    const supersededU1 = await manager.list({ scope: "user:u1", status: "superseded" });
    expect(supersededU1).toHaveLength(1);

    const activeProj = await manager.list({ scope: "project:crm", status: "active" });
    expect(activeProj).toHaveLength(1);
    expect(activeProj[0].summary).toContain("浅色");

    await manager.close();
  });

  it("enforces allowSharedWrite on manual add()", async () => {
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const manager = new MemoryManager(store);

    await expect(
      manager.add({
        userId: "u1",
        tags: ["shared:sop"],
        summary: "Attempt unauthorized shared write",
      })
    ).rejects.toThrow(InvalidRequestError);

    const added = await manager.add({
      userId: "u1",
      tags: ["personal"],
      summary: "Authorized private memory",
    });
    expect(added).toHaveLength(1);
    await manager.close();
  });

  it("consolidates strictly within a single (scope, tag) partition (supports dryRun)", async () => {
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const manager = new MemoryManager(store);

    await manager.add({
      userId: "u1",
      tags: ["notes"],
      summary: "项目 A 的部署端口是 8080，使用 Docker。",
      keywords: ["项目", "部署", "端口", "8080"],
    });
    await manager.add({
      userId: "u1",
      tags: ["notes"],
      summary: "项目 A 的部署端口是 8080，使用 Docker Compose。",
      keywords: ["项目", "部署", "端口", "docker"],
    });
    // Another user's identical note must NEVER be merged
    await manager.add({
      userId: "u2",
      tags: ["notes"],
      summary: "项目 A 的部署端口是 8080，使用 Docker。",
      keywords: ["项目", "部署", "端口", "8080"],
    });

    const dry = await manager.consolidate({ scope: "user:u1", tag: "notes", dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.mergedCount).toBe(1);
    expect((await manager.list({ scope: "user:u1", status: "active" })).length).toBeGreaterThanOrEqual(1);

    await manager.consolidate({ scope: "user:u1", tag: "notes", dryRun: false });
    expect((await manager.list({ scope: "user:u2", status: "active" }))).toHaveLength(1);

    await manager.close();
  });

  it("exports Markdown mirror files when mirrorDir is configured", async () => {
    MemoryManager.registerFsMirrorAdapter(nodeMemoryFsMirrorAdapter);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-mem-mirror-"));
    tempDirs.push(dir);

    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const manager = new MemoryManager(store, {
      retention: { mirrorDir: dir },
    });

    await manager.add({
      userId: "u1",
      tags: ["journal"],
      summary: "Today we finished the persistent memory SDK.",
      keywords: ["persistent", "memory", "sdk"],
    });
    await manager.flush();

    const scopeDirs = fs.readdirSync(dir).filter((name) => /^user_u1_[0-9a-f]{8}$/.test(name));
    expect(scopeDirs).toHaveLength(1);
    const mirrorFile = path.join(dir, scopeDirs[0], "journal.md");
    expect(fs.existsSync(mirrorFile)).toBe(true);
    const md = fs.readFileSync(mirrorFile, "utf8");
    expect(md).toContain("Today we finished the persistent memory SDK.");

    // Export / import JSON round-trip into a fresh manager
    const exportedJson = await manager.export({ scope: "user:u1", format: "json" });
    const store2 = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const manager2 = new MemoryManager(store2);
    expect(await manager2.import(exportedJson)).toBe(1);
    expect((await manager2.list({ scope: "user:u1" }))).toHaveLength(1);

    await manager.close();
    await manager2.close();
  });

  it("handles mixed-scope partial denial, L1 hash/Jaccard merges, L2 pinned protection, and tag lifecycle ops", async () => {
    const reportedErrors: string[] = [];
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const manager = new MemoryManager(store, {
      retention: { enableConflictResolution: true, maxEntriesPerTag: 2 },
      hooks: {
        onMemoryError: (info) => reportedErrors.push(info.stage),
      },
    });

    // Empty tags -> []
    expect(
      await manager.ingest({
        summary: "No tags",
        keywords: ["none"],
        kind: "fact",
        importance: 0.5,
        tags: [],
      })
    ).toEqual([]);

    // Mixed private + shared tags when allowSharedWrite: false denies shared & still writes private
    const partial = await manager.ingest({
      summary: "Keep private tag only",
      keywords: ["private", "only"],
      kind: "rule",
      importance: 0.6,
      pinned: true,
      tags: [parseScopedTag("priv", "u1"), parseScopedTag("shared:forbidden", "u1")],
    });
    expect(partial).toHaveLength(1);
    expect(partial[0].scope).toBe("user:u1");
    expect(reportedErrors).toContain("ingest");

    // Exact contentHash dedup merges tags, keeps pinned=true, and raises importance
    const hashMerged = await manager.ingest({
      summary: "  keep private tag ONLY  ",
      keywords: ["extra_kw"],
      kind: "rule",
      importance: 0.95,
      tags: [parseScopedTag("priv2", "u1")],
    });
    expect(hashMerged[0].id).toBe(partial[0].id);
    expect(hashMerged[0].tags.sort()).toEqual(["priv", "priv2"]);
    expect(hashMerged[0].importance).toBe(0.95);
    expect(hashMerged[0].pinned).toBe(true);

    // Pinned memory is NEVER superseded by L2 conflict resolution
    const afterHint = await manager.ingest({
      summary: "Trying to replace pinned private rule",
      keywords: ["replace", "pinned"],
      kind: "rule",
      importance: 1.0,
      supersedesHint: "Keep private tag only",
      tags: [parseScopedTag("priv", "u1")],
    });
    expect(afterHint[0].supersedesId).toBeUndefined();
    expect((await manager.getById(partial[0].id))?.status).toBe("active");

    // L1 near-duplicate merge picks the longer summary
    const mA = (await manager.add({
      userId: "u1",
      tags: ["docs"],
      summary: "Service uses Redis Cluster for cache layer.",
      keywords: ["service", "redis", "cluster", "cache"],
    }))[0];
    const mB = (await manager.add({
      userId: "u1",
      tags: ["docs"],
      summary: "Service uses Redis Cluster for cache layer with TLS enabled.",
      keywords: ["service", "redis", "cluster", "cache"],
    }))[0];
    expect(mB.id).toBe(mA.id);
    expect(mB.summary).toContain("TLS enabled");

    // Validation errors
    await expect(manager.add({ userId: "u1", tags: ["x"], summary: "   " })).rejects.toThrow(
      InvalidRequestError
    );
    await expect(manager.search({ query: "redis", tags: ["docs"] })).rejects.toThrow(
      InvalidRequestError
    );

    // update() recomputes tokens & contentHash; non-existent returns null/false
    expect(await manager.update("missing-id", { summary: "x" })).toBeNull();
    expect(await manager.delete("missing-id")).toBe(false);
    const updated = await manager.update(mA.id, { summary: "Short updated text." });
    expect(updated?.contentHash).not.toBe(mA.contentHash);
    expect((await manager.pin(mA.id, true))?.pinned).toBe(true);

    // Tag rename / merge / clear / prune
    expect(await manager.renameTag("user:u1", "docs", "infra")).toBe(1);
    expect(await manager.mergeTags("user:u1", ["infra"], "platform")).toBe(1);
    expect((await manager.list({ scope: "user:u1", tags: ["platform"] }))).toHaveLength(1);
    expect((await manager.getEvents(mA.id)).some((e) => e.action === "merge")).toBe(true);

    // prune() globally archives excess unpinned entries
    await manager.add({ userId: "u1", tags: ["cap"], summary: "Cap item one", keywords: ["one"] });
    await manager.add({ userId: "u1", tags: ["cap"], summary: "Cap item two", keywords: ["two"] });
    await manager.add({ userId: "u1", tags: ["cap"], summary: "Cap item three", keywords: ["three"] });
    const statsCap = await manager.getStats("user:u1", "cap");
    expect(statsCap.activeMemories).toBeLessThanOrEqual(2);
    expect(statsCap.archivedMemories).toBeGreaterThanOrEqual(1);

    // clearTag soft vs hard
    expect(await manager.clearTag("user:u1", "cap", false)).toBeGreaterThanOrEqual(1);
    expect((await manager.list({ scope: "user:u1", tags: ["cap"], status: "active" }))).toHaveLength(0);

    await manager.close();
  });

  it("supports consolidate() with LLM provider, fallback on provider failure, export includeInactive, and import validation", async () => {
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const manager = new MemoryManager(store, {
      retention: { enableConflictResolution: false },
    });

    await expect(manager.consolidate({ scope: "", tag: "notes" })).rejects.toThrow(
      InvalidRequestError
    );

    // Conflict resolution disabled -> supersedesHint does NOT supersede
    await manager.add({
      userId: "u1",
      tags: ["notes"],
      summary: "Cluster uses Node 22 runtime.",
      keywords: ["cluster", "node", "runtime"],
    });
    await manager.add({
      userId: "u1",
      tags: ["notes"],
      summary: "Cluster uses Node 24 runtime in production.",
      keywords: ["cluster", "node", "runtime", "production"],
      supersedesHint: "Node 22",
    });
    expect((await manager.list({ scope: "user:u1", tags: ["notes"], status: "active" }))).toHaveLength(2);

    // LLM provider consolidation success
    const llmMerge = await manager.consolidate({
      scope: "user:u1",
      tag: "notes",
      provider: {
        protocol: "openai",
        chat: async () => ({
          role: "assistant",
          content: "Cluster upgraded from Node 22 to Node 24 in production.",
        }),
        chatStream: async () => (async function* () {
          yield { delta: "", done: true };
        })(),
      },
    });
    expect(llmMerge.createdIds).toHaveLength(1);
    expect((await manager.getById(llmMerge.createdIds[0]))?.summary).toContain("upgraded from Node 22 to Node 24");

    // Provider failure falls back cleanly to heuristic longest-summary merge
    await manager.add({
      userId: "u1",
      tags: ["fallback"],
      summary: "Cache TTL is 60 seconds.",
      keywords: ["cache", "ttl", "seconds"],
    });
    await manager.add({
      userId: "u1",
      tags: ["fallback"],
      summary: "Cache TTL is 60 seconds for public endpoints.",
      keywords: ["cache", "ttl", "seconds", "public"],
    });
    const fbMerge = await manager.consolidate({
      scope: "user:u1",
      tag: "fallback",
      provider: {
        protocol: "openai",
        chat: async () => {
          throw new Error("provider outage");
        },
        chatStream: async () => (async function* () {
          yield { delta: "", done: true };
        })(),
      },
    });
    expect(fbMerge.createdIds).toHaveLength(1);
    expect((await manager.getById(fbMerge.createdIds[0]))?.summary).toContain("public endpoints");

    // export includeInactive shows superseded entries
    const activeOnly = await manager.export({ scope: "user:u1", format: "json", includeInactive: false });
    const withInactive = await manager.export({ scope: "user:u1", format: "json", includeInactive: true });
    expect(JSON.parse(withInactive).length).toBeGreaterThan(JSON.parse(activeOnly).length);

    // import validation & dedup
    await expect(manager.import("{}")).rejects.toThrow(InvalidRequestError);
    expect(await manager.import(activeOnly)).toBe(0); // all already exist by contentHash
    expect(await manager.import([{ invalid: true } as any])).toBe(0);

    await manager.rebuildIndex();
    await manager.close();
  });

  it("merges cross-lingual near-duplicate memories when canonical keywords strongly overlap", async () => {
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const manager = new MemoryManager(store);

    const zh = (
      await manager.add({
        userId: "u1",
        tags: ["prefs"],
        kind: "preference",
        summary: "用户偏好深色模式和紧凑表格布局。",
        keywords: ["dark_mode", "compact_table", "ui_layout", "preference"],
      })
    )[0];

    const en = (
      await manager.add({
        userId: "u1",
        tags: ["prefs"],
        kind: "preference",
        summary: "User prefers dark mode and compact table layouts.",
        keywords: ["dark_mode", "compact_table", "ui_layout", "preference"],
      })
    )[0];

    expect(en.id).toBe(zh.id);
    expect(await manager.list({ scope: "user:u1", tags: ["prefs"], status: "active" })).toHaveLength(1);

    // Different kind should NOT merge cross-lingually
    const rule = (
      await manager.add({
        userId: "u1",
        tags: ["prefs"],
        kind: "rule",
        summary: "始终在所有页面默认启用深色主题。",
        keywords: ["dark_mode", "compact_table", "ui_layout", "preference"],
      })
    )[0];
    expect(rule.id).not.toBe(zh.id);

    await manager.close();
  });
});
