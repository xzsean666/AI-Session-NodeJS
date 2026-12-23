import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  AIClient,
  SQLiteStorage,
  type IProvider,
  type ProviderChatRequest,
} from "../../src/index.js";

describe("Knowledge Base in Session Integration", () => {
  const tempKnowledgeDir = path.resolve("./test/scratch-e2e-knowledge");
  const tempDbDir = path.resolve("./test/scratch-e2e-db");

  beforeEach(() => {
    if (fs.existsSync(tempKnowledgeDir)) {
      fs.rmSync(tempKnowledgeDir, { recursive: true, force: true });
    }
    if (fs.existsSync(tempDbDir)) {
      fs.rmSync(tempDbDir, { recursive: true, force: true });
    }
    fs.mkdirSync(tempKnowledgeDir, { recursive: true });
    fs.mkdirSync(tempDbDir, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(tempKnowledgeDir)) {
      fs.rmSync(tempKnowledgeDir, { recursive: true, force: true });
    }
    if (fs.existsSync(tempDbDir)) {
      fs.rmSync(tempDbDir, { recursive: true, force: true });
    }
  });

  it("supports registering a single markdown file and binding it to SessionOptions.knowledge", async () => {
    const mdPath = path.join(tempKnowledgeDir, "api-rules.md");
    fs.writeFileSync(
      mdPath,
      `# API Rules
## Authentication
All requests must include Bearer token in Authorization header.
`
    );

    let lastSystemReceived = "";
    const mockProvider: IProvider = {
      protocol: "openai",
      chat: async (req: ProviderChatRequest) => {
        lastSystemReceived = req.system || "";
        return {
          role: "assistant",
          content: "Answer based on API rules",
        };
      },
      chatStream: async () => (async function* () {
        yield { delta: "ok", done: true };
      })(),
    };

    const ai = new AIClient({
      provider: mockProvider,
      storage: new SQLiteStorage({ dbPath: path.join(tempDbDir, "test.db") }),
    });

    await ai.knowledge.kb.register({
      id: "api-rules",
      description: "Authentication and API rules",
      path: mdPath,
    });

    const session = ai.session({
      userId: "u1",
      sessionId: "s_file_test",
      knowledge: { kbs: ["api-rules"] },
    });

    const reply = await session.chat("How do I authenticate?");
    expect(reply.content).toBe("Answer based on API rules");
    expect(lastSystemReceived).toContain("Authentication");
    expect(lastSystemReceived).toContain("Bearer token");
    expect(session.getKnowledgeService()).toBe(ai.knowledge);
    await ai.closeAsync();
  });

  it("supports registering a directory with RAG retrieval and pure string system prompt", async () => {
    fs.writeFileSync(
      path.join(tempKnowledgeDir, "01-order.md"),
      `# Order Module
## Status Transition
PENDING -> PAID -> SHIPPED -> COMPLETED
`
    );
    fs.writeFileSync(
      path.join(tempKnowledgeDir, "02-refund.md"),
      `# Refund Module
## Refund SLA
Refunds must be processed within 24 hours.
`
    );

    let lastSystemReceived = "";
    const mockProvider: IProvider = {
      protocol: "openai",
      chat: async (req: ProviderChatRequest) => {
        lastSystemReceived = req.system || "";
        return {
          role: "assistant",
          content: "Knowledge answer",
        };
      },
      chatStream: async () => (async function* () {
        yield { delta: "stream answer", done: true };
      })(),
    };

    const ai = new AIClient({
      provider: mockProvider,
      storage: new SQLiteStorage({ dbPath: path.join(tempDbDir, "test2.db") }),
    });

    await ai.knowledge.kb.register({
      id: "system-docs",
      path: tempKnowledgeDir,
      mode: "rag",
    });

    const session = ai.session({
      userId: "u2",
      sessionId: "s_dir_test",
      system: "You are the system architect.",
      knowledge: {
        kbs: ["system-docs"],
        maxTokens: 1500,
      },
    });

    await session.chat("What is the refund SLA?");
    expect(lastSystemReceived).toContain("You are the system architect.");
    expect(lastSystemReceived).toContain("Refund SLA");
    expect(lastSystemReceived).toContain("within 24 hours");

    await session.chat("What is the order status transition?");
    expect(lastSystemReceived).toContain("Status Transition");
    expect(lastSystemReceived).toContain("PENDING -> PAID");
    await ai.closeAsync();
  });

  it("supports multimodal input with image and extracts text query for RAG retrieval", async () => {
    fs.writeFileSync(
      path.join(tempKnowledgeDir, "palm-lifeline.md"),
      `# Palm Reading
## Life Line
Life line circles around the thumb mount representing vitality and constitution.
`
    );

    let lastSystemReceived = "";
    let lastMessagesReceived: any[] = [];
    const mockProvider: IProvider = {
      protocol: "openai",
      chat: async (req: ProviderChatRequest) => {
        lastSystemReceived = req.system || "";
        lastMessagesReceived = req.messages;
        return {
          role: "assistant",
          content: "Palm reading result",
        };
      },
      chatStream: async () => (async function* () {
        yield { delta: "stream answer", done: true };
      })(),
    };

    const ai = new AIClient({
      provider: mockProvider,
      storage: new SQLiteStorage({ dbPath: path.join(tempDbDir, "test3.db") }),
    });

    await ai.knowledge.kb.register({
      id: "palm",
      path: tempKnowledgeDir,
      mode: "rag",
    });

    const session = ai.session({
      userId: "u3",
      sessionId: "s_multimodal_test",
      system: "You are a master palmist.",
      knowledge: { kbs: ["palm"] },
    });

    const reply = await session.chat({
      role: "user",
      content: [
        { type: "text", text: "Please analyze my Life Line" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,12345" } },
      ],
    });

    expect(reply.content).toBe("Palm reading result");
    expect(lastSystemReceived).toContain("Life Line");
    expect(lastSystemReceived).toContain("vitality and constitution");
    expect(lastMessagesReceived.length).toBe(1);
    expect(Array.isArray(lastMessagesReceived[0].content)).toBe(true);
    await ai.closeAsync();
  });

  it("supports virtual files knowledge base without disk", async () => {
    let lastSystemReceived = "";
    const mockProvider: IProvider = {
      protocol: "openai",
      chat: async (req: ProviderChatRequest) => {
        lastSystemReceived = req.system || "";
        return {
          role: "assistant",
          content: "Answer from memory knowledge",
        };
      },
      chatStream: async () => (async function* () {
        yield { delta: "stream answer", done: true };
      })(),
    };

    const ai = new AIClient({ provider: mockProvider });
    await ai.knowledge.kb.register({
      id: "support",
      files: {
        "refund.md": "# Refund Policy\n## Processing Time\nRefunds take 3 to 5 business days.",
        "shipping.md": "# Shipping\n## Express\nExpress takes 24 hours.",
      },
      mode: "rag",
    });

    const session = ai.session({
      userId: "u_worker",
      sessionId: "s_worker_1",
      system: "You are a customer support agent.",
      knowledge: { kbs: ["support"] },
    });

    const reply = await session.chat("How long does refund take?");
    expect(reply.content).toBe("Answer from memory knowledge");
    expect(lastSystemReceived).toContain("Refund Policy > Processing Time");
    expect(lastSystemReceived).toContain("Refunds take 3 to 5 business days.");
    await ai.closeAsync();
  });
});
