# 场景舱 ScenarioDesk · 规格索引（SDD 入口）

> 本文件是**人读入口**，不参与生成；机器索引见 `specs/README.md`（`node scripts/gen-specs-index.mjs`）。
> 规范真源：`~/AiWorkspace/20-私域资产/规格驱动开发SDD-SOP.md`。
> 代码根：`apps/scenario-desktop`（Electron 壳）+ `packages/scenario-core`（纯 TS 内核）。

## 能力地图（spec → 代码 → 验收证据）

| 能力 | spec | 代码 | 状态 | 机器证据 |
|---|---|---|---|---|
| 产品边界与全局 NFR | [`scenario-desktop`](./../scenario-desktop/requirements.md) | — | 实施中 | — |
| 壳 / 安全基线 / 本地索引 / 模型通道 | [`scenario-desktop-shell`](./../scenario-desktop-shell/requirements.md) | `src/main/{index,aiBridge,indexer,safety,ipc}` | 已实现 | 单测 + 冒烟（preload/sandbox/CSP/F4/F5/索引） |
| 数据五件套（行情/资金/公告/龙虎榜/研报） | [`scenario-desktop-data-tools`](./../scenario-desktop-data-tools/requirements.md) | `packages/scenario-core/src/{quote,fundflow,announcement,lhb,research}.ts` + `src/main/tools/` | 已实现 | 单测 18/13/9/7/9 + 冒烟 14 条 |
| 写作链（bundle / 多稿 / 核查 / 文风 / 自动保存） | [`scenario-desktop-writing`](./../scenario-desktop-writing/requirements.md) | `packages/scenario-core/src/{articleBundle,drafts,markdown,factcheck,style,prompt}.ts` + `App.vue` | 已实现 | 单测 56 + 冒烟 9 |
| 凭证与体验额度（平台 / 自己的 Key） | [`scenario-desktop-credentials`](./../scenario-desktop-credentials/requirements.md) | `src/main/{config,usage,usageStore,aiBridge}.ts` + 设置抽屉 | 已实现 | 单测 16 + 冒烟 3 |
| macOS 出包（.app / dmg） | [`scenario-desktop-packaging`](./../scenario-desktop-packaging/requirements.md) | `scripts/package-mac.mjs` | 已实现 | 打包版冒烟 37/37 |
| 对话体验 v2（Markdown / 工具卡 / 证据卡） | [`scenario-desktop-chat-v2`](./../scenario-desktop-chat-v2/requirements.md) · [design](./../scenario-desktop-chat-v2/design.md) | 待实现 | 方案设计中 | 验收判据见 spec |
| 写作不丢稿（.bak / 启动恢复） | [`scenario-desktop-draft-recovery`](./../scenario-desktop-draft-recovery/requirements.md) | 待实现 | 需求编写中 | 验收判据见 spec |

## 本产品的 SDD 流程（照做即可）

1. **先 spec 后代码**：新能力先建 `specs/scenario-desktop-<slug>/requirements.md`
   （`node scripts/new-spec.mjs scenario-desktop-<slug> --design`），状态下 `需求编写中`。
2. **状态推进**：`需求编写中 → 方案设计中 → 待评审 → 已评审确认 → 实施中 → 已实现`。
   改代码的 commit message 里写 `Spec: specs/<slug>/requirements.md`。
3. **验收判据写 EARS**：当〈触发〉时，系统应〈行为〉，使得〈可观测结果〉；每条 FR 至少一条判据，
   并在 design.md 的 §5 映射到「单测文件名 / 冒烟断言名」。
4. **改行为先改 spec**：实现与 spec 冲突时，先改 spec 并在「变更日志」记一行，再改代码。
5. **提交前机器检查**：
   ```bash
   node scripts/audit-specs.mjs          # 规格门禁（新增违规必须为 0）
   node scripts/gen-specs-index.mjs      # 重建 specs/README.md
   npm run specs:index:check             # 索引是否过期（CI 用）
   ```
6. **UI 变更**：commit 需 `Proto:` 或 `Micro-exempt: R10,R11: <理由>`（见 `.githooks/commit-msg`）。

## 与任务目录文档的关系

- 产品/交互的完整论证在 `~/AiWorkspace/30-任务产物/2026-12-10-桌面端定制化场景Agent/`（12/05/07/11/15 号文档）；
- `specs/` 只放**可验收、可执行**的那一层：目标、非目标、EARS 判据、证据链接。
- 两者冲突时以**本仓 specs/** 为准（它随代码提交、受门禁约束）；任务目录文档是论证过程。
