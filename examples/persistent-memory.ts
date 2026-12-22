/**
 * Persistent Memory Example (Scoped Tags, Read/Write Separation, Zero-Leak Streaming)
 *
 * Run with a real provider by setting AI_BASE_URL, AI_API_KEY, and AI_MODEL,
 * or inspect the typed usage pattern directly.
 */
import { AIClient, type IProvider } from "../src/index.js";

// Minimal mock provider for runnable zero-key demonstration
const demoProvider: IProvider = {
  protocol: "openai",
  chat: async (req) => {
    const last = String(req.messages[req.messages.length - 1]?.content ?? "");
    if (last.includes("dark mode")) {
      return {
        role: "assistant",
        content:
          'Got it! I will prefer dark mode examples.<<<AI_MEMORY>>>{"skip":false,"summary":"User prefers dark mode themes and TypeScript strict mode.","keywords":["dark","mode","typescript","strict"],"kind":"preference","importance":0.9}<<<END_AI_MEMORY>>>',
      };
    }
    const remembered = last.includes("<retrieved_memory_context>");
    return {
      role: "assistant",
      content: remembered
        ? "Based on your saved preferences, I'll use dark mode and strict TypeScript."
        : "I don't have any saved preferences yet.",
    };
  },
  chatStream: async function* () {
    const chunks = [
      "Streaming reply ",
      "with zero memory ",
      'leakage.<<<AI_',
      'MEMORY>>>{"skip":false,"summary":"User likes concise answers.","keywords":["concise"],"kind":"preference","importance":0.7}<<<END_AI_',
      "MEMORY>>>\n",
    ];
    for (const delta of chunks) {
      yield { delta, done: false };
    }
    yield { delta: "", done: true };
  },
};

async function main() {
  const ai = new AIClient({
    provider: demoProvider,
    dbPath: ":memory:",
    memory: {
      enabled: true,
      retention: { enableConflictResolution: true },
    },
  });

  // 1. Seed a shared company SOP (requires explicit allowSharedWrite: true)
  await ai.memory.add({
    userId: "admin",
    tags: ["shared:company-sop"],
    summary: "All production PRs require at least 1 reviewer and green CI.",
    keywords: ["pr", "reviewer", "ci", "production"],
    kind: "rule",
    importance: 0.95,
    allowSharedWrite: true,
  });

  // 2. Session 1: reads shared SOP + writes only to user's private "coding" tag
  const s1 = ai.session({
    userId: "u_demo",
    sessionId: "session_1",
    system: "You are a helpful engineering assistant.",
    memory: {
      readTags: ["shared:company-sop", "coding"],
      writeTags: ["coding"],
    },
  });

  const r1 = await s1.chat("I prefer dark mode and TypeScript strict mode.");
  console.log("Turn 1 (clean):", r1.content);

  // 3. Streaming turn: hidden memory markers are stripped transparently
  const stream = await s1.stream("Give me a quick tip for clean PRs.");
  console.log("Turn 2 (stream clean):", await stream.text());

  // 4. Cross-session inheritance with the same tag
  const s2 = ai.session({
    userId: "u_demo",
    sessionId: "session_2",
    system: "You are a helpful engineering assistant.",
    memory: ["coding"],
  });
  const r3 = await s2.chat("Remind me of my TypeScript dark mode preference.");
  console.log("Turn 3 (cross-session):", r3.content);

  // 5. Governance & observability
  console.log("Stats:", await ai.memory.getStats("user:u_demo"));
  console.log("Consolidate dry-run:", await ai.memory.consolidate({ scope: "user:u_demo", tag: "coding", dryRun: true }));
  console.log("\nExported Markdown:\n" + (await ai.memory.export({ scope: "user:u_demo", format: "markdown" })));

  await ai.closeAsync();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
