# 方寸 Fangcun · 桌面端（空间 / 数据 / 写作链）

> 迁移来源：`~/workspace/artifact-collab-desktop`（12 文件映射见任务目录 `06-M0-能力盘点与迁移映射.md` §5）
> 分支：`feat/scenario-desk-s1` ｜ 依赖：Electron 45 + electron-vite 6 + Vue 3.5 + Tiptap/Yjs

## 目录

```
apps/scenario-desktop/
├── electron.vite.config.ts     # 三段构建；工作区 TS 包必须 exclude 出外部化
├── src/main/                   # 主进程：窗口 / SSE / 工具执行 / 审计 / 索引
│   ├── index.ts                # IPC 通道注册 + 生命周期
│   ├── aiBridge.ts             # 模型 SSE 通道 + 本地工具回合
│   ├── config.ts               # ~/.fangcun/config.json + env（含 indexRoots / writeRoots）
│   ├── audit.ts                # 只 append 的审计流水（无哈希链）
│   ├── smoke.ts                # 无头冒烟（SCENARIO_SMOKE=1，离线 34 项 / +网络 48 / +真模型 50）
│   ├── ipc/                    # F4：senderPolicy（来源）+ schemas（zod）+ guard（唯一入口）
│   ├── safety/                 # paths（敏感/排除）+ writeGuard（F5 写白名单）+ netGuard（出网白名单）
│   ├── indexer/                # 本地索引：db（node:sqlite + FTS5）/ scan / search
│   └── tools/                  # 工具注册 + 风险门禁 + file.read / kb.* / data.{quote,fundflow,announcement,dragon,research}
├── src/preload/index.ts        # contextBridge 白名单方法组
├── src/shared/types.ts         # 三进程共享契约
└── src/renderer/               # 场景工作区（对话流 + 产物区）
packages/scenario-core/         # 场景包校验 + 工具注册表 + 分块 + 中文分词
packages/collab-core/           # 协作内核（原样迁入，含 4 组契约测试）
```

## 首次启动：选择语言与空间

新装第一次打开会走三步（`App.vue` 的 onboarding）：

1. **选语言**：中文 / English。目录名按它生成（`00-中枢` vs `00-Hub`），之后切界面语言不改目录名。
2. **选目录**：系统目录选择器；方寸会在里面创建 `方寸空间/`。
3. **空间已就绪**：逐行展示每个目录/文件的**用途 · AI 读 · AI 写 · 人可改**，点「开始使用」进入主界面。

空间结构（zh）：

```
方寸空间/
├── 使用说明.md
├── 00-中枢/（收件箱、记忆.md、说明.md）
├── 10-工作与办公/
├── 20-知识资产/模板与规范/
├── 30-创作与产物/      ← AI 可直接写；bundle 落这里
├── 40-阅读与娱乐/
└── .fangcun/           ← workspace.json / scaffold.json（固定英文）
```

权限：只有 `30-创作与产物/` 是 AI 直接可写；记忆走「提议→确认」；模板/收件箱/娱乐只读。
初始化是**幂等**的：只补缺失项，不覆盖、不删除已有文件（单测 `workspace.test.ts` 覆盖）。

数据目录：`~/.fangcun`（旧 `~/.scenariodesk` 首次启动自动**复制**迁移，旧目录保留）。
从旧版升级后首次选空间时，旧产物会复制进 `30-创作与产物/`。

## SDD（规格驱动开发）

本产品按 `~/AiWorkspace/20-私域资产/规格驱动开发SDD-SOP.md` 开发：**先 spec 后代码**。
入口是 [`specs/scenario-desktop/index.md`](../../specs/scenario-desktop/index.md)（能力地图 + 流程）。

| 约定 | 说明 |
|---|---|
| 一个能力一个 feature | `specs/scenario-desktop-<slug>/requirements.md`（需要方案时加 `design.md`） |
| 状态机 | 需求编写中 → 方案设计中 → 待评审 → 已评审确认 → 实施中 → 已实现 |
| 判据 | 每条 FR 一条 EARS：当〈触发〉时，系统应〈行为〉，使得〈可观测结果〉 |
| 证据 | design §5 把判据映射到「单测文件 / 冒烟断言名」；没有证据的 FR 不算实现 |
| 提交 | commit message 带 `Spec: specs/<slug>/requirements.md`；改行为先改 spec |
| 门禁 | `node scripts/audit-specs.mjs` 零新增违规；`node scripts/gen-specs-index.mjs` 更新索引 |

已追认（已实现）：`shell` / `data-tools` / `writing` / `credentials` / `packaging`。
进行中：`chat-v2`（方案设计中，下一步实现）、`draft-recovery`（需求编写中）。

## 命令

```bash
cd ~/workspace/web_system-scenario-desk
pnpm install                              # 首次（本 worktree 未复用主仓 node_modules）
node apps/scenario-desktop/node_modules/electron/install.js   # 🔴 仓库 .npmrc 有 ignore-dep-scripts=true，electron 二进制需手动装
pnpm --filter scenario-desktop dev        # 起窗
pnpm --filter scenario-desktop typecheck  # tsc --noEmit
pnpm --filter scenario-desktop test       # vitest（collab-core + scenario-core + src）
pnpm --filter scenario-desktop build      # 产物 out/
SCENARIO_SMOKE=1 pnpm --filter scenario-desktop dev            # 离线冒烟（47 项）
SCENARIO_SMOKE=1 SCENARIO_QUOTE_SMOKE=1 pnpm --filter scenario-desktop dev   # + 行情/资金流/公告/龙虎榜/研报真实取数（62 项）
bash apps/scenario-desktop/scripts/dev-with-llm.sh --smoke     # + 真模型（69 项，TokenHub）
bash apps/scenario-desktop/scripts/probe-gateway.sh          # gateway 通道探测（需 AI_AGENT_TOKEN）
SCENARIO_SANDBOX=1 pnpm --filter scenario-desktop dev # sandbox:true 实测（07 §3.2）
pnpm --filter scenario-desktop package:mac     # macOS 出包：dist/Fangcun.app + .dmg（零新依赖）
```

> `pnpm --filter` 在 PATH 里没有 pnpm 时可换成 `node <dsh>/pnpm/bin/pnpm.mjs --filter scenario-desktop <script>`，
> 或直接在 `apps/scenario-desktop` 下 `node scripts/package-mac.mjs`。

🔴 **Agent 环境注意**：若 shell 里有 `ELECTRON_RUN_AS_NODE=1`（DSH / WorkBuddy 等运行时常见），
起窗前必须 `env -u ELECTRON_RUN_AS_NODE`，否则 Electron 二进制会退化成纯 Node 执行 main，
报 `SyntaxError: The requested module 'electron' does not provide an export named 'BrowserWindow'`。

## 模型通道（两条，都是配置项不是代码分支）

| provider | 端点 | 用途 |
|---|---|---|
| `gateway`（默认） | `POST <base>/api/ai-agent/agent/run` | 走 web_system 控制面（gateway 6000），自家事件协议 |
| `openai` | `POST <base>/chat/completions` | 直连 OpenAI 兼容端点（TokenHub / DeepSeek / 通义 / GLM…），流式 `choices[0].delta` |

### gateway 通道：已实测通（2026-12-10）

实测链路：`Electron main → http://localhost:8180/api/ai-agent/agent/run → ai-agent 6010 → 模型`，
响应 HTTP **201**（Nest `@Post` 默认）+ SSE 三帧：

```
data: {"type":"intent","intent":{"agentId":"general","via":"fallback"}}
data: {"type":"content_delta","content":"收到"}
data: {"type":"final","content":"收到","conversationId":"…","usage":{"prompt_tokens":912,"completion_tokens":28}}
```

🔴 **协议适配在 `packages/scenario-core/src/gatewayProtocol.ts`**（8 条单测）：`@collab/core` 的 SSE 解析契约只认
`token` / `[DONE]`（已冻结），gateway 的 `content_delta` 会被归成 info —— 不映射就等于「通道通了但一个字都不显示」。
所以 `aiBridge.runGatewayPrompt` 显式把 `content_delta→token`、`final→usage+done`、`intent→intent`。
`final.content` 是**全量**，不能再当增量追加。

自检（需要 web_system 用户 token，只进进程环境）：

```bash
AI_AGENT_BASE_URL=http://localhost:6000 AI_AGENT_TOKEN=<web_system JWT> \
  bash apps/scenario-desktop/scripts/probe-gateway.sh    # 0=200/201 有内容 · 2=401 · 3=连不上
```

### 🔴 gateway 两个必知的坑（2026-12-10 实测，都已修）

**坑 1：`fetch` 打不了 6000 端口。** 6000 在 WHATWG 的 blocked-ports 清单里（X11），
Node/undici 与 Chromium 都照规范拒绝：`fetch('http://localhost:6000/…')` 抛 `TypeError: fetch failed`，
cause 是 **`bad port`** —— 而此时 `curl localhost:6000/health` 是 200，极容易误判成「服务没起」。
所以 gateway 通道**不用 fetch**，走 `src/main/gatewayTransport.ts`（`node:http`，无黑名单）；
openai 通道（443）仍用 fetch。传输层有 4 条单测（流式/非 2xx/abort/超时）。

**坑 2：pm2 的 `--only` 在这台机器的 pm2 7.0.4 上失效。** 文档里的
`pm2 delete web-gateway && pm2 start ecosystem.apps.cjs --only web-gateway` 会把**整个 file 当成一个 app**
（进程名 `ecosystem.apps`，不监听任何端口）。实际可用做法：

```bash
pm2 delete web-gateway
cd servers/gateway && PORT=6000 pm2 start dist/main.js --name web-gateway --max-memory-restart 512M
pm2 save     # 持久化，否则下次 resurrect 又回到旧 PORT
```

判活永远看端口而不是进程名：`lsof -nP -a -p <pid> -iTCP -sTCP:LISTEN`。
本机已修：gateway 现在 6000（`pm2 save` 已固化），8180 已关。

一键接真模型（**凭证只从 `~/env_config/llm.env` 读进进程环境，不落盘、不入库**）：

```bash
bash apps/scenario-desktop/scripts/dev-with-llm.sh          # 起窗，模型通道=TokenHub
bash apps/scenario-desktop/scripts/dev-with-llm.sh --smoke  # 无头冒烟 + 一次真实模型回合
SCENARIO_MODEL=deepseek-v4-flash bash apps/scenario-desktop/scripts/dev-with-llm.sh
```

### 安装版（.app）怎么拿模型凭证（2026-12-10 补）

安装版没有 shell 环境变量（`dev-with-llm.sh` 只对它自己起的进程生效），所以 `loadConfig` 按顺序找：

| 顺序 | 来源 | 说明 |
|---|---|---|
| ① | 进程环境 | `AI_AGENT_TOKEN` / `AI_AGENT_BASE_URL` / `AI_MODEL` / `AI_MODEL_PROVIDER`（临时覆盖/排障） |
| ② | `~/env_config/llm.env` | **唯一凭证来源**；`TOKENHUB_*` 优先、`TOKENPLAN_*` 兜底；`SCENARIO_LLM_ENV` 可换路径 |
| ③ | `~/.fangcun/config.json` | 旧路径，不建议写 token |

`provider` 不显式配置时：llm.env 里有 key + baseUrl → `openai`，否则 `gateway`；
config.json 显式写了 `provider` 就尊重它。状态栏只显示 token 的**来源**
（`env_config/llm.env` / 环境变量 / config.json），**不回显 token 值**；token 只活在进程内存。

验证安装版真的取到了（把 `AI_*` 全部清掉，只留 llm.env）：

```bash
env -u ELECTRON_RUN_AS_NODE -u AI_AGENT_TOKEN -u AI_AGENT_BASE_URL -u AI_MODEL -u AI_MODEL_PROVIDER \
  SCENARIO_SMOKE=1 SCENARIO_MODEL_SMOKE=1 \
  "/Applications/Fangcun.app/Contents/MacOS/Electron"
# 期望：窗口实际 sandbox + 模型通道 — provider=openai/deepseek-v4-pro · token=llm-env
```

解析与优先级在 `src/main/config.ts`（`parseEnvFile` / `resolveChannel`，8 条单测钉住优先级与引号/注释解析）。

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

## 设置与体验额度（v1，2026-12-10 定案）

顶栏「设置」打开抽屉，只做 MVP 需要的四块：

| 块 | 内容 | 口径 |
|---|---|---|
| 模型凭证 | 二选一：**平台统一体验账号** / **我自己的 Token 账户** | 默认平台；own 模式填 Base URL + 模型 + Key |
| 体验额度 | 已用 / 额度 / 剩余 / 回合数 + 重置 | **本机计量，不是账单**；默认 20 万 tokens，可在设置里改 |
| 索引目录 | `indexRoots` 一行一个 | `/index` 不带参数时用第一个 |
| 本机路径 | 产物 / 配置 / 索引 | 只读展示，方便复制 |

🔴 三个边界（刻意这么定）：
1. **不自动塞 Keychain**（A1）：先让用户自己选「用平台体验」还是「开通自己的账户」；Keychain 等 F6。
2. **own 模式的 Key 明文存 `~/.fangcun/config.json`（权限 600）**，设置页明确提示；**永不回传**
   到渲染层（`settings:get` 只给 `hasToken`，冒烟有断言 `!('token' in settings)`）。
3. **额度超限只拦平台模式**：`credentialMode=platform` 且已用 ≥ 额度 → 回合直接拒绝并引导去设置；
   own 模式不设限（用户自己付费）。计量写 `~/.fangcun/usage.json`（600），与 config/audit 分开。

token 计量来源：兼容端点返回 `usage` 就用服务端的；没返回（实测 TokenHub 流式常不给）就按
`字符数 / 1.6` 估算并在界面标「（估算）」——**宁可高估，不把额度用穿**。

## 界面布局（v2，2026-12-11）

三栏：**方寸空间文件树（216px）｜对话｜产物区**。产物列表收进右侧抽屉，设置收进左下用户菜单。
窗口最小 960×640，1280 宽下对话约 40%、产物区约 40%。

| 区域 | 内容 | 设计取舍 |
|---|---|---|
| 顶栏 | 品牌、当前文章名、自动保存状态；右侧「新建文章 / 另存新稿 / 稿切换 / 打开 / 保存 / 新对话 / 产物 / 停止」 | **场景包选择器已移除**（内部概念不进产品）；工具列表收进 `/` 面板 |
| 左栏 | 方寸空间文件树（3–4 层，md/txt 可点开）；底部「未登录」/默认头像 + 菜单（设置） | 看得见 AI 在空间里做了什么；文件树只读预览，产物目录走 bundle 流程 |
| 右侧抽屉 | 产物 bundle 列表（任务名 + 时间）+ 新建 | 点一项打开最新一稿，点空白关闭 |
| 中栏 | 空态欢迎卡（新建 / 查票 / 打开文本）→ 消息流 → 命令 chips → 输入框 | 空态给出下一步，而不是一行「S1 空壳就位」 |
| 右栏 | 产物区标题栏（vN、完整路径、复制、事实核查、文风画像）+ 事实核查条 + 编辑器 | 编辑器正文限宽 720px 居中，长文更好读；未打开产物时显示空态引导 |
| 状态栏 | 回合状态、通道/token/沙箱、config 路径（截断 + hover 全路径） | 一行内不重复三遍同一信息 |

快捷操作：输入框上方 chips 点一下填入命令（`/read /index /search /quote /flow /notice /dragon /report`）；
输入 `/` 仍会展开完整命令面板（含已注册工具与 risk）。

选区上下文：选中文字后输入框上方出现「已选中 N 字 · 加粗 / 改写选中 / 取消」；
「加粗」直接执行（不经模型），「改写选中」把选中文字带进指令与模型上下文。

未做（有意）：审批中心 UI、多标签、主题切换、真实登录（左下为占位）；这些进 M1/M2。

## 交互约定（S1）

| 动作 | 行为 |
|---|---|
| 输入框打 `/` | 弹出命令面板：**命令**（`/read` `/index` `/search` `/quote` `/flow` `/notice` `/dragon` `/report`）+ **已注册工具**（`file.read` / `kb.*` / `data.*` · risk）。↑↓ 选择、Enter/**空格** 采纳、Esc 清空 |
| 采纳 `/read` | 直接弹系统文件选择（不再让你多按一次回车）；取消会明确回一句「已取消选择文件」 |
| `打开文本` | 选文件 → 全文进产物区；**完整路径显示在产物区标题栏，带「复制路径」按钮** |
| `/read`（不带路径） | 弹系统文件选择，选完自动发起一次读取回合 |
| `/read <路径>` | 直接读。**路径可以带空格**：按「整段 → 由长到短的前缀」逐个试文件是否存在，第一个存在的胜出 |
| `/read <路径> <一句话>` | 读文件后**把正文（上限 12000 字）+ 这句话**送模型二次生成 —— 「读这个文件，然后分析」走这条 |
| 路径解析失败 | 提示改用弹窗、或在路径前后加引号；敏感路径（`~/.ssh` 等）不要求存在，直接按凭证类拒绝 |
| 工具结果卡片 | 展示完整路径（不截断、可选中）+ 复制按钮；as_of 一并显示 |
| 复制 | 走主进程 `clipboard`（打包后是 `file://` 页面，渲染层 `navigator.clipboard` 不可靠） |
| `/index <目录>` | 扫描该目录建 FTS5 索引（只读文件、只写应用私有库）；不带目录用 `config.json` 的 `indexRoots[0]` |
| `/search <关键词>` | BM25 检索已索引目录；每条结果给片段 + 完整路径（可复制）+ 引用坐标 `path#L5-L9` + 「为什么命中」；并标索引 `as_of` |
| `/quote <代码>` | 行情快照：`/quote 600309`、`/quote sh000001`（指数必须带前缀）、可逗号批量；结果带**来源 / 数据日 / as_of**，非今日会显式提示 |
| `/flow <代码>` | 主力资金 13 关卡：算 S3/S5/S10/S20（亿元）与 Acc=A3/A20，给一票否决理由与 A/B/C/D 分级；C 只观察、D 不推荐；固定附「不构成投资建议」 |
| `/notice <代码>` | 公司公告列表（按**发布时间**倒序）；`/notice nos1225686083` 拉全文（默认截断 8000 字） |
| `/dragon <代码>` | 个股龙虎榜（`/dragon 002268`，可加 `--date 2026-12-09`）：上榜日/原因/单条净买额 + 营业部明细聚合；**未上榜是正常结果** |
| `/report <代码｜ID>` | 研报列表（`/report 600519`）或研报全文（`/report res849297670589`）；机构从标题【】前缀抽出，评级是卖方观点 |
| 保存产物被拒 | 越界写回 `path_denied`、敏感路径回 `sensitive_path`，状态栏与对话流都会显示原因（不静默） |

## 配置

`~/.fangcun/config.json`（缺省也能起窗）：

```json
{
  "baseUrl": "http://localhost:6010",
  "token": "",
  "packId": "stock-research",
  "allowedRoots": ["/Users/you"],
  "indexRoots": ["/Users/you/Documents/研报"],
  "writeRoots": ["/Users/you/Documents/研究/方寸空间/30-创作与产物"]
}
```

| 字段 | 作用 | 缺省 |
|---|---|---|
| `allowedRoots` | 读文件 / 建索引的允许范围（D-17，敏感目录另有一层排除） | `[home]` |
| `indexRoots` | `/index` 不带参数时要索引的目录（V1 不自动猜目录） | `[]` |
| `writeRoots` | **F5 写白名单**：脚本/模型给的路径只能落这些目录 | `[~/.fangcun/artifacts]`（不可移除，配置只做追加） |
| `quoteProvider` | 行情通道：`auto`（有 westock CLI 就用）/ `gtimg`（只用 HTTPS）/ `westock`（只用 CLI） | `auto` |
| `quoteBin` | westock CLI 路径 | `~/.local/bin/westock` |

环境变量优先：`AI_AGENT_BASE_URL` / `AI_AGENT_TOKEN`。
🔴 token 目前走配置文件（Keychain 在 M1 接），因此该文件权限应为 600，**不得入库**。

> 改名迁移（2026-12-10）：数据目录从 `~/.scenariodesk` 改为 `~/.fangcun`。
> 首次启动会把旧目录**复制**过来（旧目录保留，可回退）；选工作区后产物还会复制进
> `<空间>/30-创作与产物/`。

## S2 数据接入 · 行情（`data.quote`）

**两个通道，同一份腾讯口径**（skill `橙子量化` 12 §九：CLI 与 MCP 同源，不构成混源）：

| 通道 | 端点/命令 | 字段覆盖 | 何时用 |
|---|---|---|---|
| `gtimg` | `https://qt.gtimg.cn/q=sh600309,...`（GBK，`~` 分隔） | 价格/涨跌/量比/换手/PE(TTM)/PB/市值/成交额 | 默认兜底，**零依赖、免凭证**；域名经 `safety/netGuard.ts` 白名单 |
| `westock-cli` | `~/.local/bin/westock quote <codes>`（Markdown 表） | 上列全部 **+ 52 周高低、5/10/20/60 日涨幅、PE(forward)** | `auto` 模式下自动优先（本机已装即生效） |

🔴 三条硬口径（都在 `packages/scenario-core/src/quote.ts` 里钉住，18 条单测基于**真实报文**）：

1. **成交额统一亿元**（gtimg 给万元、westock 给元）；成交量统一「手」；涨跌幅「%」不做小数化。
2. **`tradeDate`（行情所属交易日）与 `asOf`（取数时刻）分开透出**，非今日判 `stale` 并在界面提示 —— 数据时效是硬要求（`10` R6 / D-38）。
3. **缺失不估算**：没返回的代码进 `missing`、非法代码进 `invalid`，绝不用 0 或上次值填空。

安全边界：CLI 是「固定二进制 + 校验过的 `sh/sz/bj`+6 位参数 + 无 shell + 8s 超时 + 1MB 输出上限」的受限子进程；
HTTPS 只允许 `qt.gtimg.cn` 一个域（新增域名必须改 `netGuard.ts`，评审可见）。
**不含**任何 web_system 服务端密钥 —— 桌面端不持有 `CONTENT_HUB_SERVICE_KEY` 之类的东西。

### 主力资金 13 关卡（`data.fundflow`）

口径来自 skill `橙子量化` / `13-main-capital-flow.md`，实现钉在 `packages/scenario-core/src/fundflow.ts`（13 条单测）：

| 层 | 规则 |
|---|---|
| 取数 | `westock fund flow <code> --start … --end …`（腾讯自选股，单位**元**） |
| 累计 | S3/S5/S10/S20 = 最近 N 个交易日主力净流入之和，统一换算**亿元**；日均 A3/A5/A10/A20；Acc = A3/A20 |
| 一票否决 | `S3<0`（资金撤离）/ `S5<0`（非短期扰动）/ `S20<0 且 S3>0`（反弹非反转） |
| 分级 | 四周期全正：Acc≥1.5 → **A 强势吸筹**；0.5≤Acc<1.5 → **B 温和吸筹**；Acc<0.5 → **C 减速流入**（只观察）；S3/S5 正但 S10/S20 负 → **D 长短背离**（不推荐） |
| 数据不足 | 不足 20 个交易日 → 直接标「关卡无法判定」，不拿更早的数据凑 |

🔴 这是**按文档规则算出来的口径**，不是投资建议；UI 必须把否决理由逐条展示（当前实测万华 600309 就是 2 条否决：S5<0 与 S20<0 且 S3>0）。

### 公告（`data.announcement`）

| 层 | 口径 |
|---|---|
| 取数 | `westock notice list <code> --limit N [--type T]` / `notice detail <id>` |
| 时间 | **只用发布时间**（`time`），`update_time`（抓取/修订）单独保留 —— 混用会把事后解读当发布时点 |
| 排序 | 按发布时间倒序（不依赖上游顺序）；列表缺条会 warning |
| 全文 | 按公告 ID 拉全文，默认截断 **8000 字**并标 `truncated`（原文不出本机的下限保护） |
| 局限 | 上游 `url` 常为空；公告类型码是数字（0=全部），语义映射未做（等场景需要再补） |

### 龙虎榜（`data.dragon`）

| 层 | 口径 |
|---|---|
| 取数 | `westock fund lhb <code> [--date D ｜ --start … --end …]`（腾讯自选股，单位**元**） |
| 不可相加 | 同一天可能因「日涨幅偏离 7%」「连续三日累计偏离 20%」各出一条记录 —— **每条独立展示，不求和**，UI/warnings 明说 |
| 席位 | 明细先去重（同一席位在买入榜/卖出榜各出现一次），再按席位聚合买/卖；「机构专用」「深股通专用」是**通道席位名**，不等于某家机构 |
| 空结果 | 区间内未上榜 → `listed=false` 的正常结果，不是取数失败 |
| 免责 | 交易所盘后披露口径；席位≠特定主体，不构成投资建议 |

### 研报（`data.research`）

| 层 | 口径 |
|---|---|
| 取数 | `westock report list <code> --limit N` / `report detail <id>` |
| 上游坑 | 「共 9999 条」是占位值、返回条数比 `--limit` 多 1 → 对外只报**收到的条数**，多出的裁剪并 warning |
| 机构 | 标题的【机构】前缀抽成 `institution`，**原标题保留**（可搜原文）；评级 `tzpj` 原样透出 |
| 全文 | 按 ID 拉正文，默认截断 8000 字（与公告同口径） |
| 免责 | 评级是卖方机构观点，不代表本产品判断 |

### 写作链：产物 bundle + 文章模板 + 引用回填（S2）

产物区不再是占位文档。点「新建文章」会在**可写白名单目录**里落一个 bundle：

```
~/.fangcun/artifacts/<YYYY-MM-DD>-<任务slug>-<HHmm>/
├── manifest.json                 # bundle_id / task / created_at / model / files / sources / revisions / compliance
└── 04-article/
    ├── draft-v1.md               # 文章骨架（可编辑，保存回到这里）
    └── draft-v2.md               # 「另存新稿」= 稿号 +1，旧稿保留（manifest.revisions 记 seeded_from）
```

模板照着 `12` 七步循环的「判断 → 交付」段生成，五节固定：

| 节 | 作用 |
|---|---|
| 一、结论 | 先写结论再写论据 |
| 二、证据 | 由「插入到文章」回填的数据块，**每条带来源 / 数据时间 / as_of / 引用坐标** |
| 三、逻辑 | 假设（标置信度）→ 支持证据 → 反证 → **失效条件** |
| 四、风险提示 | 数据时效、口径（腾讯主力=超大单+大单，跨源不可比） |
| 五、引用与数据来源 | 可回读的 `path#L5-L7` 清单 + 「不构成投资建议」 |

**引用回填**：`/quote`、`/flow`、`/notice`、`/search`、以及模型回合里的 `data.*` / `kb.search` 工具结果，
卡片上都有「插入到文章」按钮 —— 一键把 `[行情] … 来源：腾讯自选股(westock)，数据时间 …；as_of …` 插到草稿末尾。
证据是**原样搬运**，模板不替用户改写。

安全：bundle 建在 F5 写白名单内（`writeRoots`）；`doc:bundleOpen` 只允许读该目录内的 `.md`（越界回 `path_denied`）。

**多稿**（`packages/scenario-core/src/drafts.ts`）：顶栏「另存新稿」只做 +1 版、永不覆盖；
产物下拉始终打开**最新一稿**，旁边的稿下拉可切回任意历史版本。稿号不补空号（v1/v3 → 下一版是 v4），
manifest 的 `revisions[]` 记下每稿的来源稿，避免事后分不清「重写」还是「续写」。

**事实核查**（`factcheck.ts`）：点「事实核查」把正文里的**论断句**逐条映射回产物区里的证据块
（`插入到文章` 落的 blockquote 自带来源/as_of/引用坐标）。判定只看机械证据：
数字对得上（含 %/bp/亿/万/元 单位换算与 2% 舍入容差）或关键词重叠达标 → `有来源/弱支撑/无来源`。
结果可一键「插入核查结果」写成一节。🔴 覆盖率低是提醒补证据，不是判文章错；「有来源」不等于论断正确。

**文风画像**（`style.ts`）：点「文风画像」从当前正文量出句均长度/短句占比/人称/数字密度/高频词/段首习惯，
生成一组**可注入的写作约束**（明确写「不许照抄原句」）；开启后下一条 AI 指令自动带上（工具命令不受影响）。
样本 < 120 字或全是模板占位行时不给画像。

## S1 已通 / 未通（诚实清单）

| 项 | 状态 |
|---|---|
| 三进程起窗 + contextBridge 方法组 | ✅ 已跑：preview 与 dev 两种模式，冒烟离线 **34/34**、带真模型 **50/50** |
| `sandbox:true` | ✅ 实测可开（07 §3.2），前提是 preload 编译为 CJS |
| 本地工具 `file.read`（敏感/越界/二进制/截断四道闸） | ✅ 已跑 |
| 「一句话 → 一次工具 → 一条回复」 | ✅ 规则触发的本地回合（模型 tool_call 在 M1） |
| 场景包 schema 校验 + 工具注册表 | ✅ 单测覆盖 |
| 模型 SSE 通道（openai 兼容） | ✅ 已接 TokenHub 实测出流（答案 + 思考分离 + usage） |
| 模型 SSE 通道（gateway） | ⚠️ 代码已接，需 web_system 用户 token，未实测 |
| 导航守卫（will-navigate / 新窗口 deny） | ✅ 已接；拦截写审计 |
| `sandbox` | ✅ **默认已翻成 true**（`SCENARIO_SANDBOX=0` 可回退排障） |
| **本地索引 indexer**（FTS5 + 分块 + 引用坐标 + 中文 2 字词） | ✅ 已跑（见下节；用 `node:sqlite`，无原生构建） |
| **F2 CSP** | ✅ dev/prod 两套策略，冒烟断言 eval 与内联脚本被拦、加载期零违规 |
| **F4 IPC sender + zod** | ✅ 所有通道走 `ipc/guard`；非法参数/伪造字段被拒并写审计 `ipc.rejected` |
| **F5 写路径白名单** | ✅ 越界 `path_denied`、软链逃逸拦截、目录对话框视为显式授权并留审计 |
| **行情快照 `data.quote`**（腾讯双通道 + 数据时效 + 出网白名单） | ✅ 已跑：冒烟真实取数（`westock-cli` 通道，上证指数/万华） |
| **主力资金 `data.fundflow`**（13 关卡 + 多周期 + 分级） | ✅ 已跑：冒烟真实取数（600309，20 日，2 条否决），`/flow` 端到端；固定免责声明 |
| **公告 `data.announcement`**（发布时间口径 + 全文回读） | ✅ 已跑：冒烟 3 条（列表倒序、按 ID 拉全文、`/notice` UI） |
| **写作链：产物 bundle + 文章模板 + 引用回填** | ✅ 已跑：冒烟 5 条（新建模板/manifest、列表、保存走 F5、越界读拒绝、证据插入带来源与 as_of） |
| **多稿（draft-v2/v3…）** | ✅ 已跑：冒烟 4 条（另存 +1 版不覆盖、稿列表升序、manifest 记来源稿、越界目录拒绝） |
| **事实核查 + 文风画像** | ✅ 已跑：单测 24 条 + 冒烟 1 条 UI 端到端（新建 → 核查 → 插入 → 文风） |
| **龙虎榜 `data.dragon`** | ✅ 已跑：冒烟 3 条（真实取数、同日多原因「不可相加」、免责）；`/dragon` 命令 |
| **研报 `data.research`** | ✅ 已跑：冒烟 2 条（列表机构/日期/评级、卖方观点免责）；`/report` 命令 |
| **gateway 通道实测** | ✅ 已跑：201 + SSE 三帧，桌面端在 gateway 模式下冒烟 **28/28**（答案「收到」、usage 912/28）；协议差异已用 `gatewayProtocol.ts` 适配 |
| docx/pdf/xlsx 正文抽取 | ❌ 未做（只记元数据 `unsupported`，M1 接 office 解析） |
| 增量索引（文件监听） | ⚠️ 目前靠「再跑一次 `/index`」做 sha256 对账，fs.watch 在 M1 |
| **macOS 出包（.app + dmg，零新依赖）** | ✅ 已跑：出包后跑打包版冒烟 34/34（生产 CSP）；`LSEnvironment` 修掉 launchd `ELECTRON_RUN_AS_NODE` 导致的秒退 |
| **界面布局 v1（三栏 + 空态 + 命令 chips）** | ✅ 已跑：冒烟 34/34；打包版同一套布局；顶栏按钮不再换行 |
| **安装版模型凭证（llm.env 自动发现）** | ✅ 已跑：清空 `AI_*` 后安装版冒烟 36/36（真模型答复「收到」、`token=llm-env`） |
| **设置页（平台体验 / 自己的 Key）** | ✅ 已跑：冒烟 3 条（设置面不泄露 token、用量剩余、抽屉两种凭证开合） |
| **本机 token 计量 + 体验额度** | ✅ 已跑：真模型回合后账本落盘（prompt/completion/calls）；无 usage 时按字符估算并标注 |
| **对话体验 v2（Markdown / 工具卡 / 思考折叠）** | ✅ 已跑：单测 21 条；冒烟 3 条（卡片默认折叠、列表渲染、思考折叠）；重试为手工验 |
| **写作不丢稿（原子写 / .bak / 恢复点）** | ✅ 已跑：单测 7 条；冒烟 3 条（.bak 内容、恢复点识别、忽略清除）；恢复条 UI 手工验 |
| **文章标题可改（顶栏就地编辑 → H1 + manifest.task）** | ✅ 已跑：冒烟 2 条（就地编辑/取消、manifest 更新） |
| **对话 P0（system + 多轮 + 持久化 + 新对话）** | ✅ 已跑：单测 15；冒烟 2 条（新建/最近、真实回合落盘）；系统提示词来自场景包 |
| **对话跟随文档**（`bundle:<目录>` / `file:<路径>` 作用域） | ✅ 已跑：单测 2 条（不同文档互不串、补绑定）；打开文档即切会话 |
| **工具调用循环**（模型自调行情/资金/公告/龙虎榜/研报/检索/读文件） | ✅ 已跑：真模型问 600309 → 调 `data.quote` → 回答带来源/as_of；最多 10 轮 |
| **产物提议改稿**（模型 `artifact_propose` → diff 卡 → 应用/撤销） | ✅ 已跑：真模型提议「股价肯定涨」→「偏多特征」；应用写入 / 撤销还原 |
| **历史卡片还原**（工具卡 / diff 卡随会话落盘） | ✅ 已跑：重开文档可见 data.quote 卡 + 只读 diff 卡 |
| **medium 工具审批**（`kb.index` 扫空间需点允许） | ✅ 已跑：真模型索引请求 → 审批卡 → 允许成功 / 拒绝回灌 |
| **长期记忆**（模型提议 → 人确认 → 注入；可删除；写入前去重） | ✅ 已跑：单测 9；冒烟提议/确认/删除 |
| **后台账号**（web_system auth；safeStorage 会话；左下登录态） | ✅ 已跑：单测 5；探针登录返回 401 文案 |
| **记忆.md 只读投影**（DB 生成，面板编辑） | ✅ 已跑：确认/删除后文件自动更新 |
| **表格编辑**（TipTap table 扩展 + 管道序列化） | ✅ 已跑：打开表格 md 渲染 1 表 2 行 |
| **选区改写 / 改稿进度提示**（A1/A2） | ✅ 已跑：选区非空出现「改写选中」；改稿回合显示等待提示 |
| 公证 / 自动更新 / 双架构 | ❌ 未做（M2） |
| 审批中心 UI / 哈希链审计 / Keychain | ❌ 未做（M1/M2） |

## macOS 出包（开发包，`scripts/package-mac.mjs`）

**为什么不用 electron-builder**：它要新增 devDependency、下载平台工具链，而本仓库纪律是
「加依赖只手补 lockfile」（pnpm 11 会整篇重写 lockfile）。出包脚本只用 macOS 自带命令
（`ditto` / `plutil` / `codesign` / `hdiutil`），能离线跑、可进 CI、产物结构可读。

```bash
cd apps/scenario-desktop
node scripts/package-mac.mjs              # build + .app + ad-hoc 签名 + dmg
node scripts/package-mac.mjs --skip-build # 复用已有 out/（改主进程后别用）
node scripts/package-mac.mjs --no-dmg     # 只出 .app
```

产物：

| 路径 | 说明 |
|---|---|
| `dist/Fangcun.app` | 可双击；`Contents/Resources/app` 里是 `out/` + `resources/` + `node_modules/zod` |
| `dist/Fangcun-<ver>-<arch>.dmg` | 拖进 Applications 即可（ad-hoc 签名，未公证） |

🔴 **本机双击秒退的根因与修法**：launchd 环境里若带 `ELECTRON_RUN_AS_NODE=1`，双击启动会继承它 →
Electron 退化成 Node，进程 250ms 内 `exit(0)`，看起来「打不开」。脚本在 Info.plist 里写
`LSEnvironment.ELECTRON_RUN_AS_NODE=""`（应用级环境变量，只影响本 app），实测：
launchd 里设 1、Finder 双击仍能正常起窗。从**已污染的终端**里 `open` 启动仍会继承终端环境，
这时用 `env -u ELECTRON_RUN_AS_NODE open dist/Fangcun.app` 或直接双击。

冒烟验证出包（不开 dev server、走生产 CSP）：

```bash
env -u ELECTRON_RUN_AS_NODE SCENARIO_SMOKE=1 \
  "dist/Fangcun.app/Contents/MacOS/Electron"
```

本脚本**不做**：公证（notarization）、自动更新源、DMG 背景图、arm64/x64 双架构打包。
正式分发在 M2 接 electron-builder 或专用签名流程。

## 本地索引（S1 收尾）

**为什么不是 better-sqlite3**：仓库 `.npmrc` 有 `ignore-dep-scripts=true`，原生构建被跳过；
Electron 45 的 Node 24（ABI 150）与系统 Node 22 的 ABI 不同，装出来的 `.node` 还得 electron-rebuild。
**Electron 45 内置 Node 24.22 自带 `node:sqlite`（SQLite 3.53.4，含 FTS5 + bm25）** —— 零原生依赖、零构建脚本。

| 层 | 落点 | 说明 |
|---|---|---|
| 分词 | `packages/scenario-core/src/searchTokens.ts` | 中文连续段切重叠 **bigram**（「净息差」→ `净息 息差`），拉丁/数字按词；**索引与查询共用同一份**，否则召回必坏 |
| 分块 | `packages/scenario-core/src/chunk.ts` | md 认标题层级（标题路径参与检索且写入块）、csv/tsv 按行不跨块合并、超长块硬切带 overlap；**块 text 是原文精确切片** |
| 存储 | `src/main/indexer/db.ts` | `workspaces / files / chunks / chunks_fts / index_jobs`，WAL + 外键 + 每文件一个事务 |
| 扫描 | `src/main/indexer/scan.ts` | 敏感/依赖/缓存目录整目录跳过、16MB 上限、sha256 增量、扫完对账删除失联文件（只删索引不动磁盘） |
| 检索 | `src/main/indexer/search.ts` | bm25 排序 + 每文件最多 3 块 + 摘要 + 「为什么命中」+ 引用坐标；单字 CJK（「房」）走 LIKE 兜底 |
| 工具 | `src/main/tools/kb.ts` | `kb.index`（medium）/ `kb.search`（low）/ `kb.stats`（low），走既有 risk 门禁与审计 |

索引库在 `~/.fangcun/index/scenariodesk.db`；删除索引不影响审计流水。
`kb.index` 是**同步等待**的（V1）：大目录会占住主进程到扫完，进度回调已就位但 UI 还没接 —— 文件监听与后台队列排 M1。
