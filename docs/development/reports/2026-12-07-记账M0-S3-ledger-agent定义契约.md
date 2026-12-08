# 记账 M0 · S3 `ledger` agent 定义落库契约

> 2026-12-07 ｜ 性质：**S3 落库契约**（process-gate 流程凭证）
> 范围：`servers/ai-service/src/agent-def/agent-def.service.ts` 两处改动 —— `builtinSeeds()` 增 `ledger`、`seed()` 补 `streaming` 透传。
> 口径真源（只读、冻结）：`78-M0契约实施方案-2026-11-30.md` §3.3（落库值）、§4.2（`seed()` 不透传缺口）、`11` §0.1 **M2 / M3 / M4 / M5 / M26**、`14-systemPrompt终稿-ledger-2026-11-27.md` §1（prompt 正文）。

---

## 1. 为什么走 `seed()`（不手写 SQL、不新增 seed migration）

`agent_def.service.ts` 的 `seed()` 由 `AgentDefModule.onModuleInit` 调用，语义是**「缺 id 则补录为 published v1，已存在则 continue」**。它正是为「新增内置 agent」设计的：

- 手写 `INSERT` 需**同时**写 `agent_definition_versions`（否则版本历史断档），且 `system_prompt` 是 `mediumtext`，迁移重跑会覆盖运营在后台改过的 prompt；
- `78` §3.4 已逐条否决「为 ledger 单开 seed migration」。

→ 走 **A（`builtinSeeds()` + 修 `seed()` 透传）**。

## 2. 落库值

| 字段 | 值 | 依据 |
|---|---|---|
| `id` | `ledger` | `78` §3.3 |
| `name` | `记账助手` | `78` §3.3 |
| `description` | 把用户说的一句话解析成一笔或多笔收支记录（金额/收支方向/分类/时间），输出结构化数据供确认卡渲染 | `78` §3.3 |
| **`keywords`** | **`['记账','记一笔','账单','开销','报销']`（恰 5 个）** | 🔴 `11` **M2** —— **覆盖** `78` §3.3 的 16 词旧表。关键词命中置信度是常量 0.9（高于切换门槛），多一个词就会在翻译/合同会话里抢路由 |
| `systemPrompt` | `14` §1 第一对围栏之间的正文（285 行 / 15417 字符） | `78` §3.3「按围栏取，不按行号」 |
| `model` | `deepseek-v4-flash`（裸名） | `11` **M3**：写错不报错、会**静默回落 hy3** |
| `tools` | `[]` | `78` §3.3 |
| `maxSteps` | `1` | `78` §3.3 |
| `temperature` | `0.1` | `78` §3.3 |
| `memory` | `{ compactionThreshold: 20, keepRecent: 6, enabled: false }` | `78` §3.3（`enabled:false`）；`11` M5/M26：**只关摘要压缩**，历史仍加载仍落库 |
| **`streaming`** | **`false`** | 🔴 `11` **M4**（必加）：默认流式会把半截 JSON 逐字推给端侧 → 空卡 |

## 3. 🔴 必须同时修 `seed()` 透传（坑-5）

`seed()` 的两个 `create({...})` 是**逐字段列举**，其中原本**没有 `streaming`** → 即使 `builtinSeeds()` 里写了 `false`，落库仍走列默认 `1`（= 假动作）。

修法：`defRepo.create` 与 `verRepo.create` **两处**都加 `streaming: b.streaming ?? true`。
版本快照也补，是因为**日后用 admin 回滚到 v1 会把 `streaming` 丢掉**。

> 未扩面：`78` §4.2 指出的 `maxTokens` / `topP` / `thinking` 同样不透传，但**不在本单范围**，保持现状（`ledger` 的 `maxTokens:512` 因此不进库）。

## 4. prompt 取法与唯一偏离（D1，已获用户拍板「甲」）

按围栏取（当前 `14` md5 `721d1426…` / 601 行，围栏 `:129` / `:415`，正文 285 行）。⚠️ `78` §3.3 记的 `:118/:396` 已漂移 —— 正是它自己警告过的「照抄行号会静默截断 prompt」。

**唯一偏离**：正文第 134 行括注含三连反引号（`禁止 markdown 代码块围栏（```）`），与 `78` §3.3「落库前校验 `system_prompt` 内**不含** ` ``` `」直接冲突。已做**最小语义等价替换**：`（```）` → `（三连反引号）`；语义不变、落库后 `` ``` `` 计数 = 0、设计文档 `14` 未改。
**用户 2026-12-07 拍板「甲」**（语义等价替换），不需回改。

## 5. 验收判据

| # | 判据 | 期望 |
|---|---|---|
| V1 | `SELECT id,model,streaming,keywords FROM agent_definitions WHERE id='ledger'` | 1 行；`streaming=0` |
| V2 | `keywords` 逐字 | 恰 `["记账","记一笔","账单","开销","报销"]` |
| V3 | `SELECT COUNT(*) FROM agent_definitions` | 14 → **15** |
| 附加 | `system_prompt` 不含 ` ``` ` / 版本快照 1 行且 `streaming=0` | — |

## 6. 落库方式（为什么不是 pm2 重启）

pm2 的 `web-ai` **script path 指向主仓** `dist/main.js`（2026-11-09 构建，不含 ledger），本分支代码在 worktree 内。故「build + 重启 pm2」**不会生效**（只会重启旧代码，且是无谓扰动共享服务）。

采用：**从 worktree 的 dist 起最小 TypeORM 上下文，直调真实 `seed()`** —— 不改代码路径、不手写 SQL、`synchronize:false` 绝不改表结构。后续该分支合入并发布时，`seed()` 因行已存在而 **continue**（符合其「缺则补」语义）。
