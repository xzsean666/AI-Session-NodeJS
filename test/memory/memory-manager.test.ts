import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SQLiteMemoryStorage } from "../../src/storage/sqlite-memory-store.js";
import { MemoryManager } from "../../src/memory/memory-manager.js";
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

    const mirrorFile = path.join(dir, "user_u1", "journal.md");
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
});
