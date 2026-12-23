import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  KnowledgeService,
  SQLiteKnowledgeStore,
  nodeKnowledgeFsAdapter,
} from "../../dist/index.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function verify() {
  const knowledgePath = path.resolve(__dirname, "knowledge");
  const store = new SQLiteKnowledgeStore({ dbPath: ":memory:" });
  const knowledge = new KnowledgeService(store, { fsAdapter: nodeKnowledgeFsAdapter });

  console.log("=== [1] 同步并构建知识库 ===");
  const syncRes = await knowledge.kb.register({
    id: "palm-face",
    description: "东方相学面相与手相知识库",
    path: knowledgePath,
    mode: "rag",
  });
  console.log(`文件总数: ${syncRes.totalFiles}, 切片总数: ${syncRes.totalChunks}`);

  console.log("\n=== [2] 模拟面相查询: '天庭高广 悬胆鼻 仰月口 麻衣神相' ===");
  const faceCtx = await knowledge.kb.buildContext({
    kbs: ["palm-face"],
    query: "天庭高广 悬胆鼻 仰月口 麻衣神相",
    maxTokens: 2000,
    limit: 6,
  });
  console.log(`注入 Tokens 预估: ${faceCtx.injectedTokens}`);
  console.log("检索到的知识前 800 字符预览:\n", faceCtx.systemPrompt.slice(0, 800));

  console.log("\n=== [3] 模拟手相查询: '川字掌 火星贵人线 生命线 许负' ===");
  const palmCtx = await knowledge.kb.buildContext({
    kbs: ["palm-face"],
    query: "川字掌 火星贵人线 生命线 许负",
    maxTokens: 2000,
    limit: 6,
  });
  console.log(`注入 Tokens 预估: ${palmCtx.injectedTokens}`);
  console.log("检索到的知识前 800 字符预览:\n", palmCtx.systemPrompt.slice(0, 800));

  knowledge.close();
}

verify().catch(console.error);
