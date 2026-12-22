# AGENTS.md

AI 代理入口说明（适用于消费 `ai-session` SDK 的 AI，以及维护本仓库的 AI）。

## 1. 如果你要「使用」这个 SDK

优先按以下顺序读取：

1. [docs/AI/SKILL.md](docs/AI/SKILL.md) — 完整使用指南、决策表、避坑清单与可复制代码模板（人机皆宜）
2. [docs/AI/AI_REFERENCE.md](docs/AI/AI_REFERENCE.md) — 高密度 API 速查（入口导出、精确类型、默认值、已移除旧别名）
3. 专项参考：
   - Cloudflare Workers / Edge：[docs/cloudflare-workers.md](docs/cloudflare-workers.md)
   - 可运行示例：[examples/](examples/)

## 2. 如果你要「修改/维护」本仓库

按 [docs/AI_AGENT_PROMPT.md](docs/AI_AGENT_PROMPT.md) 执行，先读：

1. `git status --short`
2. [docs/AI/GOAL.md](docs/AI/GOAL.md)、[docs/AI/TASK_INDEX.md](docs/AI/TASK_INDEX.md)、[docs/AI/SESSION_STATE.md](docs/AI/SESSION_STATE.md)
3. 当前任务文件与直接相关的源码/测试

## 3. 强制文档同步规则（重要）

每当项目代码发生以下任一变更时，**必须在同一次修改中同步更新 AI 文档**，不得遗漏：

- 新增 / 删除 / 重命名公共导出（`src/index.ts`、`src/core.ts`）
- 变更配置字段、方法签名、返回结构、默认值或错误类型（`src/types/*.ts`、主要类接口）
- 变更 Provider URL 拼接、负载均衡、Tool Calling、`chatJson`、记忆提取/召回、上下文压缩或存储表结构
- 新增或弃用旧字段别名

同步清单：
- [docs/AI/SKILL.md](docs/AI/SKILL.md)（使用模板、决策表、避坑清单）
- [docs/AI/AI_REFERENCE.md](docs/AI/AI_REFERENCE.md)（类型速查、默认值、已移除别名表、SQLite 表）
- 按影响范围更新：[README.md](README.md)、[README.zh-CN.md](README.zh-CN.md)、[docs/cloudflare-workers.md](docs/cloudflare-workers.md)、[docs/AI/ARCHITECTURE.md](docs/AI/ARCHITECTURE.md)、[CHANGELOG.md](CHANGELOG.md)

## 4. 验证命令

```bash
pnpm run typecheck && pnpm run build && pnpm test
```
