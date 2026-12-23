# TASK-025: 实现统一 `KnowledgeService`（`.kb` + `.tag` + `createTool`）并移除旧 `KnowledgeManager`

## 状态

DONE

## 依赖

TASK-023, TASK-024

## 目标

实现单一统一的 `KnowledgeService`（纯编排逻辑可进 `ai-session/core`，Node 文件扫描/监听插件化分离），内置应用级命名知识库（`.kb`）、多租户 Scoped Tag 知识库（`.tag`）、公开检索/上下文构建以及通用模型无关的 `createTool()`。

## 允许修改范围

- `src/knowledge/knowledge-service.ts`（新增，纯 runtime-agnostic 服务）
- `src/knowledge/fs-sync.ts`（新增，Node.js 目录扫描/增量同步/`fs.watch` 封装）
- `src/knowledge/knowledge-manager.ts`（删除）

## 交付要求

1. 复用现有 `chunkMarkdown`、`extractMarkdownTOC`、`extractCodeSkeleton`、`parseScopedTag`、`resolveSessionTags`、`defaultTokenEstimator`。
2. `knowledge.kb`：
   - `register(input)` / `upsert(input)` / `deleteDoc(kbId, docId)` / `delete(kbId)` / `sync(kbId)` / `listSources()` / `listDocs(kbId)` / `search(options)` / `buildContext(options)`
3. `knowledge.tag`：
   - `upsert(input)` / `syncDirectory(input)` / `deleteDoc(input)` / `deleteTag(input)` / `listSources(input)` / `listDocs(input)` / `listTags(input)` / `search(options)` / `buildContext(options)`
   - 默认 `allowSharedWrite: false`，严禁跨用户 `user:other:...` 读写。
4. 统一编排方法：
   - `search(options)` / `buildContext(options)`（支持仅查 `kb`、仅查 `tag` 或显式同时查两者）
   - `createTool(options)`：生成通用 `ToolSpec`，仅向模型暴露授权源的 `id`/`tag` 与 `description`，执行时服务端强校验交集，严禁信任模型传入 `userId` 或越权源。
   - `getStats()` / `close()`（统一释放所有 `fs.watch` 句柄）。
5. 移除旧 `src/knowledge/knowledge-manager.ts`。

## 验收标准

- 无需手动维护 `Map<string, KnowledgeManager>`。
- `createTool()` 对未授权源/越权 tag 严格拦截。
- `knowledge.kb` 与 `knowledge.tag` 互不串读。
- `ai-session/core` 不包含 `node:fs` 导入。
