# 场景舱 ScenarioDesk · 桌面端（S1 空壳）

> 迁移来源：`~/workspace/artifact-collab-desktop`（12 文件映射见任务目录 `06-M0-能力盘点与迁移映射.md` §5）
> 分支：`feat/scenario-desk-s1` ｜ 依赖：Electron 45 + electron-vite 6 + Vue 3.5 + Tiptap/Yjs

## 目录

```
apps/scenario-desktop/
├── electron.vite.config.ts     # 三段构建；工作区 TS 包必须 exclude 出外部化
├── src/main/                   # 主进程：窗口 / SSE / 工具执行 / 审计
│   ├── index.ts                # IPC 白名单 + 生命周期
│   ├── aiBridge.ts             # 模型 SSE 通道 + 本地工具回合
│   ├── config.ts               # ~/.scenariodesk/config.json + env
│   ├── audit.ts                # 只 append 的审计流水（无哈希链）
│   ├── smoke.ts                # 无头冒烟（SCENARIO_SMOKE=1）
│   └── tools/                  # 工具注册 + 风险门禁 + file.read
├── src/preload/index.ts        # contextBridge 16 方法
├── src/shared/types.ts         # 三进程共享契约
└── src/renderer/               # 场景工作区（对话流 + 产物区）
packages/scenario-core/         # 场景包 schema/校验 + 工具注册表
packages/collab-core/           # 协作内核（原样迁入，含 4 组契约测试）
```

## 命令

```bash
cd ~/workspace/web_system-scenario-desk
pnpm install                              # 首次（本 worktree 未复用主仓 node_modules）
node apps/scenario-desktop/node_modules/electron/install.js   # 🔴 仓库 .npmrc 有 ignore-dep-scripts=true，electron 二进制需手动装
pnpm --filter scenario-desktop dev        # 起窗
pnpm --filter scenario-desktop typecheck  # tsc --noEmit
pnpm --filter scenario-desktop test       # vitest（collab-core + scenario-core + src）
pnpm --filter scenario-desktop build      # 产物 out/
SCENARIO_SMOKE=1 pnpm --filter scenario-desktop dev   # 无头冒烟，结果打 stdout，退出码收口
SCENARIO_SANDBOX=1 pnpm --filter scenario-desktop dev # sandbox:true 实测（07 §3.2）
```

🔴 **Agent 环境注意**：若 shell 里有 `ELECTRON_RUN_AS_NODE=1`（DSH / WorkBuddy 等运行时常见），
起窗前必须 `env -u ELECTRON_RUN_AS_NODE`，否则 Electron 二进制会退化成纯 Node 执行 main，
报 `SyntaxError: The requested module 'electron' does not provide an export named 'BrowserWindow'`。

## 模型通道（两条，都是配置项不是代码分支）

| provider | 端点 | 用途 |
|---|---|---|
| `gateway`（默认） | `POST <base>/api/ai-agent/agent/run` | 走 web_system 控制面，自家事件协议 |
| `openai` | `POST <base>/chat/completions` | 直连 OpenAI 兼容端点（TokenHub / DeepSeek / 通义 / GLM…），流式 `choices[0].delta` |

一键接真模型（**凭证只从 `~/env_config/llm.env` 读进进程环境，不落盘、不入库**）：

```bash
bash apps/scenario-desktop/scripts/dev-with-llm.sh          # 起窗，模型通道=TokenHub
bash apps/scenario-desktop/scripts/dev-with-llm.sh --smoke  # 无头冒烟 + 一次真实模型回合
SCENARIO_MODEL=deepseek-v4-flash bash apps/scenario-desktop/scripts/dev-with-llm.sh
```

推理模型会先吐 `reasoning_content`（思考）再吐 `content`（答案）：UI 里思考单独着灰斜体，
不进产物区。解析器在 `packages/scenario-core/src/openaiSse.ts`，7 条契约测试钉住半包/`[DONE]`/错误帧。

## 图标

品牌资产在 `assets/logo/variants/`（web_system 仓内）。**图标一律从 SVG 生成，不要手改 PNG**：

```bash
node scripts/build-icons.mjs --preview        # 5 个候选对照图 → /tmp/scenario-icons/sheet.png
node scripts/build-icons.mjs --emit brand-egg # 出正式图标集
```

| 候选 id | 说明 | 48px 可读性 |
|---|---|---|
| `brand-egg`（**当前默认**） | 品牌 App 图标原样：橙卡 + 白蛋 | ✅ 清晰 |
| `tadpole` | 蝌蚪标记（带尾巴），与 web 端图标区分开 | ✅ 清晰（tip 小点略像天线） |
| `brand-egg-dark` | 深色版：暗卡 + 橙蛋 | ✅ 清晰 |
| `tadpole-dark` | 深色蝌蚪 | ✅ 清晰 |
| `agent-window` | 暗底窗口 + 橙蛋，桌面隐喻最直白 | ⚠️ 小尺寸糊 |

产物（都在 `resources/`，因为仓库根 `.gitignore` 的 `build/` 会把 `apps/*/build` 一起忽略）：
`icon.png`(512，dev Dock 用) · `icon-1024.png` · `icon.icns`(10 尺寸，打包用) · `icon-<id>.svg`(源)。
M2 接 electron-builder 时把 `icon` 指到 `resources/icon.icns` 即可。
🔴 dev 模式下 macOS 默认显示 Electron 图标，`src/main/index.ts` 里显式 `app.dock.setIcon()` 才能看到自己的图标。

> 品牌手册写 App 图标 1024×1024，但仓里的 `logo-app-icon.png` 只有 384×384；本脚本直接从 SVG 重出，
> 不做位图放大（放大必糊）。

## 交互约定（S1）

| 动作 | 行为 |
|---|---|
| 输入框打 `/` | 弹出命令面板：**命令**（当前 `/read`）+ **已注册工具**（`file.read` · risk）。↑↓ 选择、Enter/**空格** 采纳、Esc 清空 |
| 采纳 `/read` | 直接弹系统文件选择（不再让你多按一次回车）；取消会明确回一句「已取消选择文件」 |
| `打开文本` | 选文件 → 全文进产物区；**完整路径显示在产物区标题栏，带「复制路径」按钮** |
| `/read`（不带路径） | 弹系统文件选择，选完自动发起一次读取回合 |
| `/read <路径>` | 直接读。**路径可以带空格**：按「整段 → 由长到短的前缀」逐个试文件是否存在，第一个存在的胜出 |
| `/read <路径> <一句话>` | 读文件后**把正文（上限 12000 字）+ 这句话**送模型二次生成 —— 「读这个文件，然后分析」走这条 |
| 路径解析失败 | 提示改用弹窗、或在路径前后加引号；敏感路径（`~/.ssh` 等）不要求存在，直接按凭证类拒绝 |
| 工具结果卡片 | 展示完整路径（不截断、可选中）+ 复制按钮；as_of 一并显示 |
| 复制 | 走主进程 `clipboard`（打包后是 `file://` 页面，渲染层 `navigator.clipboard` 不可靠） |

## 配置

`~/.scenariodesk/config.json`（缺省也能起窗）：

```json
{ "baseUrl": "http://localhost:6010", "token": "", "packId": "stock-research", "allowedRoots": ["/Users/you"] }
```

环境变量优先：`AI_AGENT_BASE_URL` / `AI_AGENT_TOKEN`。
🔴 token 目前走配置文件（Keychain 在 M1 接），因此该文件权限应为 600，**不得入库**。

## S1 已通 / 未通（诚实清单）

| 项 | 状态 |
|---|---|
| 三进程起窗 + contextBridge 16 方法 | ✅ 已跑：preview 与 dev 两种模式、sandbox 两种取值各 8/8 PASS |
| `sandbox:true` | ✅ 实测可开（07 §3.2），前提是 preload 编译为 CJS |
| 本地工具 `file.read`（敏感/越界/二进制/截断四道闸） | ✅ 已跑 |
| 「一句话 → 一次工具 → 一条回复」 | ✅ 规则触发的本地回合（模型 tool_call 在 M1） |
| 场景包 schema 校验 + 工具注册表 | ✅ 单测覆盖 |
| 模型 SSE 通道（openai 兼容） | ✅ 已接 TokenHub 实测出流（答案 + 思考分离 + usage） |
| 模型 SSE 通道（gateway） | ⚠️ 代码已接，需 web_system 用户 token，未实测 |
| 导航守卫（will-navigate / 新窗口 deny） | ✅ 已接；拦截写审计 |
| `sandbox` | ✅ **默认已翻成 true**（`SCENARIO_SANDBOX=0` 可回退排障） |
| 本地索引 indexer（SQLite FTS5） | ❌ 未做（M1；better-sqlite3 原生构建被 .npmrc 的 ignore-dep-scripts 跳过，需单独处理） |
| 审批中心 UI / 哈希链审计 / 自动更新 / Keychain | ❌ 未做（M1/M2） |
