> ⚠️ **2026-11-09 勘误**：本文三处 `~/workspace/web_system_dev`（§1 开发区 / §3 步骤① / §5 初始化备忘）**均已废弃、该 worktree 不存在**。当前多 worktree 并行舰队以 [`docs/development/multi-agent-dev.md` §1](./multi-agent-dev.md) 的实时 `git worktree list` 为准。三区分离与分支命名规范正文仍有效。

# 开发流程：三区分离（2026-09-17 建立）

> 起因：用户指出此前改动是"在发布源目录里直接改、直接验"的 —— 分支流程有，
> 但**没有隔离的调试环境**：开发目录 = 发布源，端到端验证直接打在本机生产（6200 / 真库）上。
> 本文档固定三区分离的做法。

## 1. 三个区

| 区 | 路径 | 用途 | 禁忌 |
|---|---|---|---|
| **开发** | `~/workspace/web_system_dev`（git worktree） | 写代码、跑单测、建分支、提交 PR | ❌ 不要跑 `publish-deploy-console.sh`（它会动线上服务） |
| **发布源** | `~/workspace/web_system`（只留 master） | 合并后从这里构建发布 | ❌ 不要在上面开发/切分支改代码 |
| **影子库** | MySQL `web_system_deploy_shadow` | 演练数据库改动 | ❌ 不要把应用指到它上面跑 |

## 2. 分支命名规范（与 CI 强相关）

> 2026-09-20 定：统一用 `feature/*` / `fix/*`。原因是 `.github/workflows/auto-pr.yml`
> **只匹配这两个前缀**自动建 PR 到 master，用错前缀就得手动建。

| 前缀 | 用途 | push 后自动建 PR 到 master |
|---|---|---|
| `feature/*` | 新功能 / 重构 | ✅ 自动 |
| `fix/*` | 缺陷修复 | ✅ 自动 |
| `feature/test` | **本地集成分支**（各功能 PR 的 base，见 `integration-branch.md`） | ❌ 刻意排除（避免噪音 PR） |
| `chore/*` `docs/*` `refactor/*` 等 | 杂项 / 文档 / 纯重构 | ❌ 不自动，需手动建 PR |

规则：

```bash
git checkout -B feature/my-work master    # ✅ 从 master 拉，小写 + 连字符
git checkout -B fix/login-500 master      # ✅ 修缺陷
git checkout -B feat/my-work master       # ❌ 不要用 feat/：不匹配 auto-pr，得手动建 PR
```

- 分支名只用**小写字母、数字、连字符**（例：`feature/deploy-console-domain-split`）
- 集成分支 `feature/test` 的用法与自动发布见 `integration-branch.md`、`gh-actions-release.md`
- 手动建 PR：`gh pr create --base master --head <分支>`（凭据：`gh` 需注入 `GH_TOKEN`，取 `~/env_config/github.env` 的 `web_system`（实测可用）；**仓库根 `.env` 的 `GITHUB_PR_TOKEN` 实测 401 已失效，勿用**。`origin` 走 SSH ⇒ `git fetch/push` 不依赖 PAT。注入命令见 `docs/协作指令速查.md` §5）

## 3. 日常步骤

```bash
# ① 开发：在 worktree 里建分支
cd ~/workspace/web_system_dev
git checkout -B feature/xxx master

# ② 自测（只跑受影响的套件）
cd servers/deploy-console && npx jest src/<受影响的目录>
cd apps/deploy-console  && npx vue-tsc --noEmit -p tsconfig.json
#   ⚠️ 「最后再全量」不再是默认动作：改动若命中共享面（packages/types、packages/shared、packages/ui、
#      agent-core 协议、服务入口的全局 filter/guard/interceptor、TypeORM 全局配置与 migrations、
#      jest/tsconfig/CI 基建），禁止直接 `pnpm -r test` —— 先出「测试范围提案」让**人工确认**
#      走全量还是抽样；抽样必须先梳理核心接口清单（≥5 条 + 未覆盖范围）。
#      判据与模板：~/AiWorkspace/20-私域资产/研发流程SOP.md §7
#      未命中共享面 → 只跑受影响包，不请示。

# ③ 涉及数据库改动 —— 先在影子库演练
cd ~/workspace/web_system
node scripts/db-shadow.mjs create                                   # 复制结构+数据
node scripts/db-shadow.mjs run migrations/pX-xxx.mjs                # 演练（真库不动）
node scripts/db-shadow.mjs status                                   # 对比
#   通过 → 申请时间窗口 → 停服务 → 真库执行 → 发布 → 验证

# ④ PR：分支 → CI（L1 结构 / build+test / 红线扫描）→ squash 合入 master
#    门禁全景（哪层拦、什么级别、怎么豁免）：docs/development/质量门禁总纲.md → gates/01-日常使用.md
# ⑤ 发布：只在发布源做
cd ~/workspace/web_system && git pull --ff-only && ./scripts/publish-deploy-console.sh
```

## 4. 真机验证要申请窗口

下面这些会**真的重启服务或改真数据**，做之前先跟用户约时间，不要随手执行：

- 重建/重启任何 pm2 进程（gateway 重启 = 所有微前端与 API 短暂不可用）
- 数据库 `RENAME` / `UPDATE` / 删表
- 跑完整发布流水线（会经过审批挂起，且会替换线上 dist）

## 5. worktree 初始化备忘

新 worktree 首次使用需要：

```bash
cd ~/workspace/web_system_dev
pnpm install --frozen-lockfile          # 15s 左右（命中缓存）
pnpm --filter @web-system/shared build  # 内部包产物，否则 jest 报 TS2307: Cannot find module '@web-system/shared'
pnpm --filter @web-system/ui build      # 同上（前端 vue-tsc 报 TS2307: '@web-system/ui'）
```

## 6. 收尾

- 交付前 `git status` 必须干净（临时脚本用完即删，不要留在仓库里）
- 迁移类脚本必须**幂等可重跑**，并在脚本头部写清回滚方式
