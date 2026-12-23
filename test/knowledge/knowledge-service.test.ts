import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  AIClient,
  SQLiteStorage,
  SQLiteKnowledgeStore,
  InMemoryKnowledgeStore,
  KnowledgeService,
  InvalidRequestError,
  chunkMarkdown,
  extractMarkdownTOC,
  extractCodeSkeleton,
  nodeKnowledgeFsAdapter,
  type IProvider,
  type KnowledgeSearchEvent,
} from "../../src/index.js";

describe("Unified KnowledgeService & Chunker", () => {
  const tempDir = path.resolve("./test/scratch-knowledge-svc");

  beforeEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    fs.mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe("chunkMarkdown & extractMarkdownTOC", () => {
    it("chunks markdown by heading levels and creates breadcrumbs", () => {
      const md = `
# E-Commerce Architecture
Introduction text here. <!-- HTML comment to be stripped -->
![diagram](https://example.com/diag.png)

## Order Service
Handles order placement.

### Cancellation Rule
Only PENDING orders can be cancelled.

## Payment Service
Handles Stripe & PayPal integration.
`;

      const sections = chunkMarkdown("docs/architecture.md", md);
      expect(sections.length).toBeGreaterThanOrEqual(3);

      const cancelSection = sections.find((s) => s.heading.includes("Cancellation Rule"));
      expect(cancelSection).toBeDefined();
      expect(cancelSection?.breadcrumbs).toEqual([
        "docs/architecture.md",
        "E-Commerce Architecture",
        "Order Service",
        "Cancellation Rule",
      ]);
      expect(cancelSection?.content).toContain("Only PENDING orders can be cancelled.");

      const toc = extractMarkdownTOC("docs/architecture.md", md);
      expect(toc.title).toBe("E-Commerce Architecture");
      expect(toc.headings.map((h) => h.heading)).toContain("Order Service");
      expect(toc.headings.map((h) => h.heading)).toContain("Payment Service");
    });
  });

  describe("extractCodeSkeleton", () => {
    it("extracts TypeScript interfaces, types and exported function signatures without bodies", () => {
      const code = `
import { Database } from "sqlite";

export interface User {
  id: string;
  name: string;
}

export type UserRole = "admin" | "member";

export function calculateDiscount(price: number, role: UserRole): number {
  const tax = 0.05;
  if (role === "admin") {
    return price * 0.8;
  }
  return price * 0.95;
}
`;

      const skeleton = extractCodeSkeleton("src/user.ts", code);
      expect(skeleton).toContain("export interface User");
      expect(skeleton).toContain("export type UserRole");
      expect(skeleton).toContain("calculateDiscount(price: number, role: UserRole): number");
      expect(skeleton).toContain("/* implementation omitted */");
      expect(skeleton).not.toContain("const tax = 0.05");
    });
  });

  describe("KnowledgeService.kb incremental sync & virtual files", () => {
    it("indexes directory incrementally and updates only modified/deleted files", async () => {
      const store = new SQLiteKnowledgeStore({ dbPath: ":memory:" });
      const svc = new KnowledgeService(store, { fsAdapter: nodeKnowledgeFsAdapter });

      const doc1 = path.join(tempDir, "doc1.md");
      const doc2 = path.join(tempDir, "doc2.md");
      fs.writeFileSync(doc1, "# Document 1\n## Section 1\nContent of doc 1");
      fs.writeFileSync(doc2, "# Document 2\n## Section 2\nContent of doc 2");

      const r1 = await svc.kb.register({
        id: "proj",
        description: "Project documentation",
        path: tempDir,
        mode: "rag",
      });
      expect(r1.totalFiles).toBe(2);
      expect(r1.updatedFiles).toBe(2);
      expect(r1.totalChunks).toBeGreaterThanOrEqual(2);

      const r2 = await svc.kb.sync("proj");
      expect(r2.totalFiles).toBe(2);
      expect(r2.updatedFiles).toBe(0);
      expect(r2.isIncremental).toBe(true);

      await new Promise((r) => setTimeout(r, 20));
      fs.writeFileSync(doc1, "# Document 1 Modified\n## Section 1 New\nUpdated content");
      const r3 = await svc.kb.sync("proj");
      expect(r3.updatedFiles).toBe(1);

      fs.unlinkSync(doc2);
      const r4 = await svc.kb.sync("proj");
      expect(r4.totalFiles).toBe(1);
      expect(r4.deletedFiles).toBe(1);

      svc.close();
    });

    it("supports virtual files and content in pure InMemoryKnowledgeStore", async () => {
      const svc = new KnowledgeService(new InMemoryKnowledgeStore());
      await svc.kb.register({
        id: "faq",
        description: "Customer FAQ",
        files: {
          "shipping.md": "# Shipping\n## Express\nWorldwide express shipping takes 3 days.",
          "refund.md": "# Refund\n## Window\nRefunds must be requested within 30 days.",
        },
      });

      const ctx = await svc.kb.buildContext({
        kbs: ["faq"],
        prompt: "You are a support assistant.",
        query: "How long does express shipping take?",
      });
      expect(ctx.systemPrompt).toContain("You are a support assistant.");
      expect(ctx.systemPrompt).toContain("Worldwide express shipping takes 3 days.");
      expect(ctx.matchedKbs).toEqual(["faq"]);
      expect(ctx.matchedTags).toEqual([]);
      svc.close();
    });

    it("scopes totalChunks strictly per KB source", async () => {
      const store = new SQLiteKnowledgeStore({ dbPath: ":memory:" });
      const svc = new KnowledgeService(store);

      const rA = await svc.kb.register({ id: "kb-a", content: "# A\n## One\nAlpha text" });
      const rB = await svc.kb.register({ id: "kb-b", content: "# B\n## Two\nBeta text\n## Three\nGamma text" });

      expect(rA.totalChunks).toBe(1);
      expect(rB.totalChunks).toBe(2);
      svc.close();
    });
  });

  describe("KnowledgeService.tag multi-tenant isolation & security", () => {
    it("enforces allowSharedWrite=false by default and rejects cross-user tag access", async () => {
      const svc = new KnowledgeService(new InMemoryKnowledgeStore());

      expect(() =>
        svc.tag.upsert({
          userId: "alice",
          tags: ["shared:sop"],
          docId: "d1",
          content: "Should fail",
        })
      ).toThrow(InvalidRequestError);

      expect(() =>
        svc.tag.upsert({
          userId: "alice",
          tags: ["user:bob:private"],
          docId: "d2",
          content: "Cross tenant write",
        })
      ).toThrow(InvalidRequestError);

      svc.tag.upsert({
        userId: "admin",
        tags: ["org:acme:sop"],
        docId: "reimb",
        description: "ACME reimbursement rules",
        content: "# SOP\nUse code ACME-42 for reimbursement.",
        allowSharedWrite: true,
      });

      svc.tag.upsert({
        userId: "alice",
        tags: ["notes"],
        docId: "travel",
        description: "Alice private travel notes",
        content: "# Travel\nAlice prefers aisle seats and budget $2000.",
      });

      await expect(
        svc.tag.search({ userId: "bob", readTags: ["user:alice:notes"], query: "aisle" })
      ).rejects.toThrow(InvalidRequestError);

      const aliceHits = await svc.tag.search({
        userId: "alice",
        readTags: ["notes", "org:acme:sop"],
        query: "reimbursement",
      });
      expect(aliceHits).toHaveLength(1);
      expect(aliceHits[0].content).toContain("ACME-42");

      const bobHits = await svc.tag.search({
        userId: "bob",
        readTags: ["notes"],
        query: "aisle",
      });
      expect(bobHits).toEqual([]);
      svc.close();
    });
  });

  describe("KnowledgeService.createTool() generic whitelist routing", () => {
    it("exposes only authorized source descriptions and intersects caller-selected sources", async () => {
      const svc = new KnowledgeService(new InMemoryKnowledgeStore());

      await svc.kb.register({
        id: "product",
        description: "Product capabilities and SLA",
        content: "# Product\n## SLA\nEnterprise uptime SLA is 99.99%.",
      });
      await svc.kb.register({
        id: "internal-admin",
        description: "Secret internal runbook",
        content: "# Secret\nMaster key rotation steps SECRET-KEY-123.",
      });
      svc.tag.upsert({
        userId: "alice",
        tags: ["notes"],
        description: "Alice personal project notes",
        docId: "proj",
        content: "# Notes\nProject codename is ZEPHYR.",
      });

      const tool = svc.createTool({
        name: "lookup_kb",
        kbs: ["product"],
        userId: "alice",
        readTags: ["notes"],
        maxTokens: 1000,
      });

      expect(tool.name).toBe("lookup_kb");
      expect(tool.description).toContain("kb:product: Product capabilities and SLA");
      expect(tool.description).toContain("user:alice:notes: Alice personal project notes");
      expect(tool.description).not.toContain("internal-admin");

      // Authorized query narrowed to product KB
      const okRes = (await tool.execute!(
        { query: "SLA uptime", sources: ["kb:product"] },
        { callId: "c1", toolName: "lookup_kb", userId: "alice", sessionId: "s1" }
      )) as any;
      expect(okRes.matchedKbs).toEqual(["product"]);
      expect(okRes.context).toContain("99.99%");

      // Attempted escalation to unauthorized KB returns empty result
      const blockedRes = (await tool.execute!(
        { query: "SECRET-KEY-123", sources: ["kb:internal-admin"] },
        { callId: "c2", toolName: "lookup_kb", userId: "alice", sessionId: "s1" }
      )) as any;
      expect(blockedRes.chunks).toEqual([]);
      expect(blockedRes.context).toBe("");

      // Cross-user tag cannot be bound at tool creation time
      expect(() =>
        svc.createTool({ userId: "bob", readTags: ["user:alice:notes"] })
      ).toThrow(InvalidRequestError);

      svc.close();
    });
  });

  describe("AIClient integration: CachedStorage unwrap, buildExternalContext, hooks, and ResponseCache safety", () => {
    it("unwraps CachedStorage so client.knowledge persists to SQLite, fires onKnowledgeSearch, and prevents cross-user cache leaks", async () => {
      const searchEvents: KnowledgeSearchEvent[] = [];
      let callCount = 0;
      const mockProvider: IProvider = {
        protocol: "openai",
        chat: async (req) => {
          callCount++;
          return { role: "assistant", content: `reply-${callCount}:${req.system?.includes("ALICE-ONLY") ? "alice" : "bob"}` };
        },
        chatStream: async () => (async function* () {})(),
      };

      const client = new AIClient({
        provider: mockProvider,
        storage: new SQLiteStorage({ dbPath: ":memory:" }),
        storageCache: true,
        cache: true,
        memory: true,
        hooks: {
          onKnowledgeSearch: (e) => searchEvents.push(e),
        },
      });

      expect(client.knowledge.store).toBeInstanceOf(SQLiteKnowledgeStore);

      await client.knowledge.kb.register({
        id: "shared-docs",
        description: "General documentation",
        content: "# Docs\n## API\nUse Bearer tokens for all API calls.",
      });
      client.knowledge.tag.upsert({
        userId: "alice",
        tags: ["private"],
        docId: "a",
        content: "# Secret\nAlice token ALICE-ONLY.",
      });
      client.knowledge.tag.upsert({
        userId: "bob",
        tags: ["private"],
        docId: "b",
        content: "# Secret\nBob token BOB-ONLY.",
      });

      await client.memory.add({
        userId: "alice",
        tags: ["prefs"],
        summary: "Alice prefers concise bullet-point answers.",
        keywords: ["concise", "bullet", "answers"],
        kind: "preference",
        importance: 0.9,
      });

      // Generic external context composer pulls knowledge + memory together
      const ext = await client.buildExternalContext({
        userId: "alice",
        query: "API token concise",
        knowledge: { kbs: ["shared-docs"], readTags: ["private"], maxTokens: 1200 },
        memory: { readTags: ["prefs"], maxTokens: 400 },
      });
      expect(ext.systemPrompt).toContain("Bearer tokens");
      expect(ext.systemPrompt).toContain("ALICE-ONLY");
      expect(ext.systemPrompt).toContain("concise bullet-point answers");
      expect(searchEvents.length).toBeGreaterThanOrEqual(1);

      // Tagged session bypasses shared ResponseCache so alice and bob never collide
      const sAlice = client.session({
        userId: "alice",
        sessionId: "sa",
        knowledge: { readTags: ["private"] },
      });
      const sBob = client.session({
        userId: "bob",
        sessionId: "sb",
        knowledge: { readTags: ["private"] },
      });

      const rAlice = await sAlice.chat("Show my token");
      const rBob = await sBob.chat("Show my token");
      expect(rAlice.content).toContain("alice");
      expect(rBob.content).toContain("bob");
      expect(callCount).toBe(2);

      const health = await client.getHealth();
      expect(health.knowledge?.enabled).toBe(true);
      expect(health.knowledge?.kb?.chunks).toBe(1);
      expect(health.knowledge?.tag?.chunks).toBe(2);
      expect(health.knowledge?.kb?.hasFTS5).toBe(true);

      await client.closeAsync();
    });
  });
});
