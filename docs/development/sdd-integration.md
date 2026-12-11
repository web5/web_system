# SDD 执行卡：阶段 ↔ 产物 ↔ 命令 ↔ 门禁 ↔ 角色

> 定位：一页纸对照，避免做需求时来回翻 SOP / 门禁总纲 / 协作指令三份文档。
> 真源：流程 `~/AiWorkspace/20-私域资产/规格驱动开发SDD-SOP.md`（只读）；
> 门禁 `docs/development/质量门禁总纲.md`；动作门与 trailer `docs/协作指令速查.md`。
> 跨 agent 的流程入口：skill `.agents/skills/sdd/SKILL.md`（CodeBuddy 用 `.codebuddy/skills/sdd/` 指针）。
> 本页只做对照，不新增门、不复制 SOP 正文。

## 1 阶段对照

| 阶段 | 产物（`specs/<feature>/`） | 命令 | 机器门 | 评审角色 | DSH 对应 |
|---|---|---|---|---|---|
| 开工 | — | `npm run check:specs` | CI `specs-gate` | — | skill `sdd` 自动加载 |
| Specify | `requirements.md` | `npm run new:spec -- <slug> --design` | R1–R8（`audit-specs`） | — | `write` + `ask_user_question` |
| Clarify | `requirements.md` §2 / §8 | — | R7 / R8 | 用户拍板 | `ask_user_question` |
| Plan | `design.md`（必要时 `api-design.md`） | — | C2 `Design: pass`；契约面 C3 `Contract: pass` | `design-reviewer` | plan mode（`/plan` + `exit_plan_mode`） |
| Tasks | `tasks.md` | — | C7 `Plan: pass`（功能级改动） | `rd-plan` | `todo_write` |
| Implement | 代码 + 测试 | 受影响包 jest / `vue-tsc --noEmit` | L2 pre-commit + L3 CI | `rd-execute` | bash / fs / jobs / subagent |
| Verify | 状态行 + 验收证据 | `npm run check:specs`、`npm run specs:index:check`、`node scripts/report-spec-criteria.mjs --json` | `specs-gate` 绿 | `rd-review` | bash + `present` |

> 门号语义与触发面只查 `docs/development/gates/02a-需求流程机制.md` §3；本页只做阶段映射。

## 2 入口与顺序

1. 进仓读 `AGENTS.md` → 2. 加载 skill `sdd` → 3. `npm run check:specs` → 4. 定位或新建 feature →
5. 规格到 `已评审确认` → 6. 写 `tasks.md` → 7. TDD 实现 → 8. 收尾证据 + 索引 + 三表交付。

## 3 跨 agent 能力与降级声明

| 智能体 | 硬 L1（写码前机器拦） | 降级路径 |
|---|---|---|
| CodeBuddy | PreToolUse hooks（项目 `.codebuddy/settings.json`） | —（原生） |
| Claude Code | PreToolUse hooks（项目 `.claude/` 已配） | 未配则同 DSH |
| Codex | `.codex/hooks.json`（需 TUI `/hooks` 信任一次） | 未配则软 L1 |
| DSH | **无 PreToolUse 通道** | 软 L1（本页 + skill 自查）；最终契约在 L2 / L3 |
| pi 等无 hook 的 | 无 | 同上 |

> DSH 的硬约束只有三层：会话权限/沙箱、L2 `.githooks`（提交时）、L3 CI（PR 时）。
> **任何「DSH 已硬拦写码」的说法都不成立**；其流程执行靠 `AGENTS.md` + skill 自查。

## 4 相关

- 多会话/worktree 纪律：`docs/development/multi-agent-dev.md`
- 动作门速查：`docs/协作指令速查.md` §2
- 门禁机制：`docs/development/gates/02a-需求流程机制.md`
- 契约评审：`docs/api/contracts.md`
