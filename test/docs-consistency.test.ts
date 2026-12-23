import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { VERSION } from "../src/index.js";
import { VERSION as CORE_VERSION } from "../src/core.js";

const ROOT = path.resolve(__dirname, "..");

const DOC_FILES = [
  "AGENTS.md",
  "llms.txt",
  "README.md",
  "README.zh-CN.md",
  "docs/AI/SKILL.md",
  "docs/AI/AI_REFERENCE.md",
  "docs/AI/ARCHITECTURE.md",
  "docs/AI/GOAL.md",
  "docs/AI_AGENT_PROMPT.md",
  "docs/cloudflare-workers.md",
];

describe("Docs & Version Consistency Guard", () => {
  it("keeps package.json version aligned with entrypoints and AI_REFERENCE.md", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      version: string;
    };
    expect(VERSION).toBe(pkg.version);
    expect(CORE_VERSION).toBe(pkg.version);

    const ref = fs.readFileSync(path.join(ROOT, "docs/AI/AI_REFERENCE.md"), "utf8");
    expect(ref).toContain(`v${pkg.version}`);
  });

  it("has zero broken relative markdown links across key documentation files", () => {
    const broken: string[] = [];
    for (const rel of DOC_FILES) {
      const fullPath = path.join(ROOT, rel);
      const text = fs.readFileSync(fullPath, "utf8");
      const dir = path.dirname(fullPath);

      for (const m of text.matchAll(/\[[^\]]*\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
        const target = m[1];
        if (/^(https?:|mailto:|data:)/.test(target)) continue;
        if (!fs.existsSync(path.resolve(dir, target))) {
          broken.push(`${rel} -> ${target}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it("does not reintroduce removed legacy config aliases in usage docs", () => {
    for (const rel of ["docs/AI/SKILL.md", "docs/cloudflare-workers.md", "README.md", "README.zh-CN.md"]) {
      const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
      expect(text).not.toMatch(/\bendpoints\s*:/);
      expect(text).not.toMatch(/\bpinSession\s*:/);
    }
  });

  it("keeps SQLite schema versions aligned between src and AI docs", () => {
    const readConst = (rel: string, name: string): string => {
      const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
      const m = src.match(new RegExp(`${name}\\s*=\\s*(\\d+)`));
      expect(m, `${name} not found in ${rel}`).not.toBeNull();
      return m![1];
    };

    const sessionV = readConst("src/storage/sqlite-storage.ts", "SESSION_SCHEMA_VERSION");
    const kbV = readConst("src/storage/sqlite-knowledge-schema.ts", "KNOWLEDGE_SCHEMA_VERSION");
    const memV = readConst("src/storage/sqlite-memory-schema.ts", "MEMORY_SCHEMA_VERSION");

    for (const rel of ["docs/AI/AI_REFERENCE.md", "docs/AI/ARCHITECTURE.md"]) {
      const doc = fs.readFileSync(path.join(ROOT, rel), "utf8");
      for (const m of doc.matchAll(/`session_storage`\s*v(\d+)/g)) {
        expect(m[1], `${rel} session_storage`).toBe(sessionV);
      }
      for (const m of doc.matchAll(/`knowledge_storage`\s*v(\d+)/g)) {
        expect(m[1], `${rel} knowledge_storage`).toBe(kbV);
      }
      for (const m of doc.matchAll(/`persistent_memory`\s*v(\d+)/g)) {
        expect(m[1], `${rel} persistent_memory`).toBe(memV);
      }
    }
  });
});
