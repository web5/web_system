# web_system 工程 · Agent 协作纪律入口

> 多会话并行开发纪律**真源** → `docs/development/multi-agent-dev.md`
> 跨项目方法论（五层治理模型）→ `~/AiWorkspace/20-私域资产/Vibe Coding 治理规范.md`（尤其 ③ 执行隔离层）
>
> **在 web_system 仓库干活的 agent，进入本目录后必须先读这两份，再动手。**
> 不要在 `README.md` 或本文件复制纪律正文——正文在上方真源文件，本文件只做指针。

## 核心铁律（速记，详情见真源）

1. **一分支一 worktree**：当前多个 worktree 在跑（`git worktree list` 看实况）；主仓 `web_system` **必须停在 `master`**，开发一律在自己的 worktree 里，**不要在主仓上开发 / 抢 HEAD**。🔴 **把主仓 HEAD 切到任何功能分支 = 主动撤掉发布闸门**（纪律文件只活在 master 时才会被进主仓的 agent 读到，切走即失效；2026-11-09 实翻过，见 `docs/development/multi-agent-dev.md` §9）。
2. **提交前 `git branch --show-current`** + **逐路径 `git add`（禁 `-A`）**。
3. **构建必须在自己 worktree 的 cwd**（防「构建源错位」：在发布源构建，分支改动进不了产物，且无报错）。
4. **禁 `kill -9` 共享服务** 6000(gateway) / 6200(deploy-console)；要重启先跟占用方打招呼。
5. **微前端四步铁律**：构建(mf) → 拷贝 → 改版本表 → 等 10s / 重启（见 `docs/development/admin-dev.md` §一·C）。

## SDD（规格驱动开发）

本仓库任何非平凡改动遵循 SDD：Specify(`requirements.md`) → Clarify → Plan(`design.md`) → Tasks(`tasks.md`) → Implement → Verify。
详细步骤加载 skill `sdd`（`.agents/skills/sdd/SKILL.md`）；方法真源：
`~/AiWorkspace/20-私域资产/规格驱动开发SDD-SOP.md`。一页执行卡：`docs/development/sdd-integration.md`。

- 先 `npm run check:specs` 看体系状态；新 feature 一律 `npm run new:spec -- <slug> --design`，不手抄章节。
- 写码前确认 `specs/<feature>/requirements.md`、`design.md` 状态已到 `已评审确认`；未到先评审，不落码。
- `tasks.md` 每项绑定验收判据（`V#`/`FR`）；实现按 TDD；收尾逐条给证据。
- 提交门禁与 trailer（`Design` / `Plan` / `Contract` / `Code`）见 `docs/协作指令速查.md` §2；
  本地 `npm run check:specs` 必须绿。
- 非 CodeBuddy 智能体（DSH / Codex / pi）没有 PreToolUse hook：按本段 + skill 自查（软 L1），
  以 L2 `.githooks` / L3 CI 为最终契约。完整对照见 `docs/development/sdd-integration.md`。

## 其他入口

- 本地开发总入口：`docs/development/local-dev-guide.md`
- AI 任务红线（UI / 发布 / 契约 / 代码评审门）：`docs/协作指令速查.md`
- 发布唯一入口：`web-system-deploy` skill（deploy-console 自身永远手动）
