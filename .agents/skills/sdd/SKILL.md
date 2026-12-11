---
name: sdd
description: web_system 规格驱动开发（SDD）执行流程。做功能、接口、页面、数据或其它非平凡改动前使用：先定位或新建 specs/<feature>/，确认 requirements/design 状态与 EARS 验收判据，拆 tasks 后按 TDD 实现，收尾跑门禁并逐条给证据。
whenToUse: 在 web_system 仓库内做任何非平凡改动；用户提到 spec、需求、设计、方案、拆任务、验收；或要求新增/修改接口、页面、服务、数据结构时。
---

# SDD · web_system

> 本文件是 SDD 流程的**唯一执行入口**（跨 agent 共用；CodeBuddy 侧 `.codebuddy/skills/sdd/SKILL.md` 只是指针）。
> 方法论真源：`~/AiWorkspace/20-私域资产/规格驱动开发SDD-SOP.md`（SOP v1.2，只读）。
> 门禁真源：`docs/development/质量门禁总纲.md`、`scripts/redline/gates.yaml`；阶段↔门号↔命令对照见 `docs/development/sdd-integration.md`。
> 本文件只写执行步骤，不复制 SOP 正文；正文改动只改真源。

## 开工前（30 秒）

1. `npm run check:specs`：红了先修体系，不在红体系上加需求。
2. `git branch --show-current` + `git worktree list`：确认在自己的分支/worktree 里干活（见 `docs/development/multi-agent-dev.md`），主仓 `web_system` 停 `master`。
3. `ls specs` 并读相关 `specs/<feature>/requirements.md`、`design.md`；已有 feature 沿用既有约定，不另起一套。

## 阶段 1 · Specify

- 新 feature：`npm run new:spec -- <slug> --design`（生成 8 章节骨架 + 状态行；不手抄章节名）。
- 已有 feature：只改对应章节，并在「变更日志」记一行。
- 必须：文件顶部有 `> 状态：<枚举> ｜ YYYY-MM-DD`；FR 用 EARS；每条判据至少 1 个锚点（测试名/接口字段/阈值/固定文案）。
- 禁止：`plan.md`、`requirement.md`、中文或自由主题文件名（SOP §2.2）。

## 阶段 2 · Clarify

- 待确认项打包成**一次**提问（DSH 用 `ask_user_question`），不逐条打断。
- 拍板写进 `## 2. 已确认前提 D1..Dn`；被否的方案也记一行。
- 残留 `[NEEDS CLARIFICATION]` = 规格未完成，不进入设计。

## 阶段 3 · Plan

- `design.md` 覆盖：架构与数据流、接口与错误码、数据模型与迁移、失败模式、测试策略、回滚。
- 状态到 `已评审确认` 才算过门；评审走 `design-reviewer`（CodeBuddy）或 DSH plan mode（`/plan` + `exit_plan_mode`）。
- 契约/数据变更：按 `docs/api/contracts.md` 出契约表。

## 阶段 4 · Tasks

- `tasks.md` 每项绑定验收判据（`V#` / `FR-x.y`），标依赖与 `[P]` 可并行。
- 同步任务板（DSH `todo_write` / CodeBuddy TODO）；一项一验收。

## 阶段 5 · Implement（TDD）

- 红 → 绿 → 重构；一次只动一个任务。
- 命中共享面（`packages/types`、`packages/shared`、`packages/ui`、`packages/agent-core/src/interfaces`、全局 filter/guard/interceptor、TypeORM 全局配置、`archive/migrations/**`、jest/tsconfig/CI）：先出「测试范围提案」等人确认，禁止直接 `pnpm -r test`。
- commit 按动作门带 trailer（`Proto` / `Design` / `Contract` / `Code` / `Plan` / `Release`），见 `docs/协作指令速查.md` §2。

## 阶段 6 · Verify

- 只跑受影响包：后端 `cd servers/<svc> && npx jest src/<目录>`；前端 `npx vue-tsc --noEmit -p tsconfig.json`。
- `npm run check:specs` 必须绿；改了 `specs/` 就 `npm run specs:index` 重生成索引，`npm run specs:index:check` 校验。
- 逐条给验收证据（测试名/命令输出/接口返回/固定文案），更新 `> 状态：已实现 ｜ <日期>`。
- 交付按三表：A 待确认 / B 待验证（可复制命令）/ C 产物（绝对路径），见 `~/AiWorkspace/20-私域资产/AI协作交付规范-表格化收尾.md`。

## 越界与退回

- 发现 spec 错了：改 spec 并记变更日志，再重做；不在代码里打补丁绕过规格。
- 用户口头同意 ≠ 评审通过：`已评审确认` 必须落库到状态行。
- 存量无锚点判据不专项重写（SOP §4.1.2），但本次新增/改动的判据必须带锚点。

## 命令速查

| 用途 | 命令 |
|---|---|
| 新建 spec | `npm run new:spec -- <slug> --design` |
| 新建 spec（只看将创建什么） | `npm run new:spec -- <slug> --design --dry-run` |
| 体系门禁 | `npm run check:specs` |
| 重生成索引 | `npm run specs:index` |
| 索引一致性 | `npm run specs:index:check` |
| 判据锚点统计（只量不设门） | `node scripts/report-spec-criteria.mjs --json` |
