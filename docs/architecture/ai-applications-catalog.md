# AI 应用清单（agent_definitions）

> 开关：CHANGELOG=off · HISTORY_NOTE=off · FAQ_KEEP=on

> **这份文档是干什么的**
> 回答一个问题：**线上到底有哪些 AI 应用**。
> 架构讨论、方案设计、写代码举例时，请以本文列出的应用为准。
>
> ⚠️ 常见错误：拿「论文抓取」「日报生成」当 AI 应用举例 —— 它们**不是**本工程的 AI 应用，
> 只是外部自动化任务。本工程的 AI 应用一律是 `agent_definitions` 表里的一行。
>
> 事实来源：`servers/ai-service/src/agent-def/agent-def.service.ts` 的 `builtinSeeds()`
> 与 `scripts/seed-music-agent.sql`。本文不含推测内容，未实现的见 §6。

---

## 1. 建模方式：一个 AI 应用 = 表里的一行

**工程里没有 `ai_app` / `ai_application` / `ai_capability` / `ai_scene` 这样的表。**

```
AI 应用        → agent_definitions 表的一行（id 即应用标识）
AI 能力        → 该行的 capabilities / tools 字段（CapabilityRef 引用）
提示词模板     → 该行的 system_prompt 字段（没有独立的 prompt 模板表）
模型绑定       → 该行的 model 字段（单值字符串，无外键、无中间表）
历史版本       → agent_definition_versions 表
运行记录       → agent_runs / run_metrics 表
```

两个服务要分清：

| 服务 | 路径 | 角色 |
| --- | --- | --- |
| **ai-service** | `servers/ai-service` | **管理面 + 定义持有方**。CRUD / 发布 / 回滚 / seed，对外提供 internal 拉取接口 |
| **ai-agent** | `servers/ai-agent` | **执行面**。跑 AgentEngine：意图路由、ToolRegistry、MCP 调用、SSE 推送 |

同步链路：两个服务各自 `agent-def-sync.service.ts` 启动时拉取 + **30s 轮询** upsert 到本地 `AgentRegistry`。改完定义不用重启，30 秒内生效。

---

## 2. 应用清单：三个环境口径不同（2026-11-27 分环境直查 `agent_definitions`）

> 🔴 **不要再写「线上共 14 个」。** 14 是**本机库**的行数；线上 `kedou-dev` / `kedou-prod` 各只有 **8** 行。
> 本节按四个口径分别给出 —— 任何单一数字都不足以回答「线上到底有几个应用」。

| 口径 | kedou-dev（线上） | kedou-prod（线上） | 本机 |
| --- | --- | --- | --- |
| `agent_definitions` 表内行数 | **8** | **8** | **14** |
| 已发布可用（`status='published'` 且 `enabled=1`，见 §2.1） | **8** | **7** | 本次未统计 |

prod 比 dev 少的那一条是 `general`：`status='draft'` 且 `published_at=NULL`。

**三环境差集**（逐条核对过；下面那张 14 行表全部是**本机行**）

- **本机独有 7 条**：`acc-agent`、`baike`、`emotion`、`general-assistant`、`horoscope`、`tool`、`widget-demo`
- **线上独有 1 条**：`music`（音乐推荐官；dev / prod 均 `status='published'` + `enabled=1`，`system_prompt` 488 字）—— **线上有、本机无**，故不在这张表里，详见 §3.2
- **共有 7 条**：`bianbian`、`contract-risk`、`deploy`、`general`、`study-assistant`、`translate`、`web-system-dev`

即：本机 14 = 7 独有 + 7 共有；线上 8 = 1 独有 + 7 共有；三环境并集 15 个 id。

| id | 名称 | 模型 | 能力 | 定位 | 环境归属 |
| --- | --- | --- | --- | --- | --- |
| `acc-agent` | 验收Agent | `hy3` | 1 个 skill（`web-system-paper`；不产生工具） | 验收场景助手，加载论文学习技能出动态 | 本机独有 |
| `baike` | 百科科普 | `hy3` | 无工具（纯模型） | 百科科普问答，先结论后原理 | 本机独有 |
| `bianbian` | 变变创作助手 | `hy3` | 1 个 tool（`image-gen`） | 面向小朋友的形象/场景 AI 生图 | 三环境共有 |
| `contract-risk` | 合同翻译官 | `deepseek-v4-flash` | 4 个 tool | 合同条款风险体检，算真实利率与维权金额 | 三环境共有 |
| `deploy` | 发布助手 | `deepseek-v4-flash` | 9 个 mcp | 微前端发布、灰度与回滚的流水线助手 | 三环境共有 |
| `emotion` | 情感陪聊 | `hy3` | 3 个 tool | 情绪陪伴为主，兼做音乐推荐出卡片 | 本机独有 |
| `general` | 通用助手 | `hy3` | 3 个 tool | 日常问答与闲聊兜底，能力上只剩音乐推荐 | 三环境共有（prod 为 `draft`） |
| `general-assistant` | 通用问答 | `deepseek-v4-flash` | 3 个 tool（`tools` 里的 `web-search` 被忽略） | 全能问答主入口，联网搜索未生效 | 本机独有 |
| `horoscope` | 星座时运 | `hy3` | 无工具（纯模型） | 星座时运娱乐解读，强制带免责声明 | 本机独有 |
| `study-assistant` | 科豆学习助手 | `hy3` | 1 个 tool（`image-gen`） | 少儿学习辅导，可调用生图辅助讲解 | 三环境共有 |
| `tool` | 工具服务 | `hy3` | 无工具（纯模型；虽名为工具服务） | 汇率/天气/计算入口，当前未挂任何工具 | 本机独有 |
| `translate` | 语言翻译官 | `deepseek-v4-flash` | 无工具（纯模型） | 四段式翻译与润色，纯模型无工具 | 三环境共有 |
| `web-system-dev` | web_system 研发助手 | `deepseek-v4-flash` | 4 个 mcp（2 个 ref / 4 条授权） | 检索本仓库工程知识答研发问题 | 三环境共有 |
| `widget-demo` | Widget 演示助手 | `hy3` | 1 个 tool（`present-widget`） | 对话内生成投票/图表/表单组件演示 | 本机独有 |

**读这张表前必须知道的四件事**

1. **「能力」列是实际生效的集合，不是数据库原始字段。** 判据见 §5.2：`capabilities` 非 NULL 时 `tools` 整列被忽略（空数组 `[]` 也算非 NULL）。
2. **`model` 列以本环境字典为准**，判据与自查 SQL 见 §5.1。本表模型只有 `hy3` 与 `deepseek-v4-flash` 两个值，**没有任何 `deepseek/` 前缀**。
3. **本表是 2026-11-27 直查本机库的结果**；各环境的字典与定义可能不同，跨环境引用前请自行核对。
4. 表只列 id / 名称 / 模型 / 能力 / 定位五项，**`maxSteps`、`temperature`、`systemPrompt` 等运行参数不在表内**，见 §3。

> ⚠️ 三处最容易误读，先说明：
> - `acc-agent` 的能力是 **`skill` 不是 `tool`**。skill 是行为守则，不进工具列表，所以它「有技能、无工具」（不是「1 个工具」）。
> - `general-assistant` 是**唯一**一条 `tools` 被 `capabilities` 吃掉的：`tools` 写着 `web-search`，但 `capabilities` 是 3 个音乐工具，实际拿不到联网。其余 `capabilities`/`tools` 双非空的条目属同集冗余或 mcp 口径差异，不是缺陷。
> - 🔴 **全表 14 条没有任何一条实际生效 `web-search`** —— 这是**授权层面**（定义侧）的结论：没有 agent 被授予该工具，所以任何请求都不会真的发起联网调用。**但「没人被授权」不等于「环境跑不了搜索」，两层要拆开：**
>   - **授权层面**：14 条的生效集合里没有 `web-search`（即本条结论），⇒ 对全部 agent 不可用；
>   - **凭据层面（运行时）**：ai-agent 只注册了 `WsaSearchProvider`（`servers/ai-agent/src/agent/agent.module.ts:121`），其 `isAvailable()` 只要求 `TENCENT_SECRET_ID` / `TENCENT_SECRET_KEY`（`packages/agent-core/src/search/providers/wsa.provider.ts:86-88`），而本机 `servers/ai-agent/.env` 这两项**均存在且非空** ⇒ `web-search` 工具在**本机**是可用的。`BING_SEARCH_API_KEY` 在本机确实不存在，但读取它的 `bing.provider.ts` **未在 ai-agent 注册**，与本机的可用性无关。
>   - ⚠️ **dev / prod 两环境**的凭据与 provider 注册情况**本次未验证**（未连线上库/容器）；腾讯云 WSA 侧是否已开通、密钥是否有该接口权限也**未发起真实请求**。故本机只能说「配置层齐备」，**不能说「一定调得通」**。

其中 `translate` / `contract-risk` / `general` 是用户最常提到的三个，也是**外部自动化任务之外**的代表性应用。

### 2.1 「已发布可用」的唯一口径

**定论**：「已发布可用」= `status='published' AND enabled=1`，**与 `agent_definition_versions` 有无版本行无关**。

```sql
SELECT * FROM agent_definitions
 WHERE status = 'published' AND enabled = 1 AND deleted_at IS NULL;
```

- **代码位置**：`servers/ai-service/src/agent-def/agent-def.service.ts:303` —— `getPublished()` 写的就是 `defRepo.find({ where: { status: 'published', enabled: true } })`。`deleted_at IS NULL` **不是手写的**：实体继承 `AbstractEntity` 的 `@DeleteDateColumn`，TypeORM 对 `find()` 自动附加（`remove()` 走物理删除，该列目前恒 NULL，但过滤条件照样生效）。
- **唯一出口**：`GET /internal/agent-definitions`（`agent-def/agent-def.internal.controller.ts:18`，ai-service :6003）。gateway **不代理** `/internal/*`，只有内网 / 服务间可达；ai-agent 与 ai-service 各自的 `agent-def-sync.service.ts` 每 30s 拉一次，覆盖本地 `AgentRegistry`。全仓仅此一处判定可用性，**没有任何一处 join `agent_definition_versions`**。
- **为什么不是「有版本行」**：`music` 是 `status='published'` + `enabled=1` + `published_at` 有值，但 `agent_definition_versions` **0 行** —— 它由 `scripts/seed-music-agent.sql:38`（带 `ON DUPLICATE KEY UPDATE ... status='published'`）直连 SQL 写入，绕过 `publish()`，因此不写版本行。按「有版本行」算会漏掉它（dev 7 / prod 6），该口径不成立。
- **`published_at` 不参与判定**：代码里没有任何一处按 `published_at` 过滤。它与 `status` 在 `publish()` / `rollback()` / `seed()` 里恒同进同退，但 `enabled` 与它**正交**（`setEnabled()` 不动 `status` / `published_at`），所以「`published_at` 非空」不能替代本口径。
- **实测数**（2026-11-30 只读直查）：dev **8** / prod **7**；本机未取数（2026-11-27 只统计过表内行数 14）。
- 🔴 **改口径必须同步三处**：本节 + 台账 `#9300` + 看板/统计取数脚本。只改一处必然漂移。


---

## 3. 逐个应用详情

> 本节覆盖 **15 条 = 本机 14 条 + 线上独有 `music`**（`music` 在本机库中不存在，见 3.2）。与 §2「三环境并集 15 个 id」自洽。
>
> 🔴 **本节数字以库为准，与代码种子 `builtinSeeds()`（`servers/ai-service/src/agent-def/agent-def.service.ts`）不一致时以库为准。** 本节历史上是照代码种子写的，2026-11-27 逐条比对后发现 4 节共 9 处实质不符（`translate` / `music` / `general` / `contract-risk`），已修正。
>
> ⚠️ 另有一条通病：**14 条 agent 的 `keywords` 列全为 NULL**。本节各处列出的「路由关键词」都只存在于代码种子，**没有一条落库**，因此关键词规则路由在当前库状态下不会命中任何一条。

### 3.1 `translate` 语言翻译官

- **模型**：`deepseek-v4-flash`（库实际值；代码种子写的是 `hy3`）
- **能力**：无工具（纯模型能力），`maxSteps: 4`，`temperature: 0.3`
- **输出契约（硬性，顺序固定）**：【推荐译文】【直译对照】【委婉版】【语气要点】四段
- **路由关键词**（仅存在于代码种子，库 `keywords` 为 NULL）：`翻译` `译成` `翻成` `英文怎么说` `英语怎么说` `英文怎么讲` `英语怎么讲` `中文怎么说` `日语怎么说` `韩语怎么说` `用英语` `用英文` `润色` `translation`
- **红线**：不删减、不臆造；专有名词/人名照原样保留
- **注意**：关键词是**字面量子串**匹配（拼成 `|` 正则），所以「英文怎么说」覆盖不了「英语怎么说」——同类说法必须逐个列全。2026-10-08 事故就是这个原因。
- 另有一份历史种子 `specs/kedou-ai-minigram/agent-translate.sql`，与代码种子 id 相同、name/model 不同，属历史双份；库里的 `name` 是「语言翻译官」。

### 3.2 `music` 音乐推荐官 —— **线上在跑，本机没有**

2026-11-27 分环境直查（同一轮查询同时取了定义表与渠道表）：

| 环境 | `agent_definitions` 里的 `music` | `music_providers`（渠道配置） |
| --- | --- | --- |
| kedou-dev | **有**：`status='published'` + `enabled=1`，`system_prompt` 488 字 | 只有 `qqmusic_h5`（`h5`）一条 |
| kedou-prod | **有**：`status='published'` + `enabled=1`，`system_prompt` 488 字 | `qqmusic`（`mini_program`）+ `qqmusic_h5`（`h5`）两条 |
| 本机 | **无**：`agent_definitions` 0 行，`agent_definition_versions` 也无任何 `music` 版本 | 已有 legacy `qqmusic`（`mini_program`）一条，不是零配置 |

所以 `scripts/seed-music-agent.sql`（第 38 行 `INSERT INTO agent_definitions`）**不是孤儿种子 —— 它在线上已生效，只是本机未执行**。谁在本机跑它，谁就会补出本节描述的这条 `music`。

⚠️ 三环境的 `music_providers` 并不一致（见上表）：本机是 legacy `mini_program` 渠道、dev 只有 `h5`、prod 两者都有。所以任何「音乐卡片在各环境表现一致」的假设都不成立，比对前先确认渠道。

本机因为没有这条定义，本节描述的三个能力（`list-music-providers` / `present-music-card` / `save-music-taste`）挂在本机的 `general`、`emotion`、`general-assistant` 三条定义上（见 §3.3）。线上 `music` 自身的能力集合本次未逐条核对，引用其字段前请自行直查。

本节原有的两条纪律与环境无关，继续适用于现在承载这三个工具的各条 agent：

- **红线**：歌名歌手必须真实存在，不确定就换一首确定的，绝不编造
- **注意**：`capabilities` 字段必须是 **NULL 而不是 `[]`**（见 §5.2）——`translate` 恰好是 `[]` 的反例

配套表 `music_providers`（渠道配置，三环境取值见上表，**不可只按 `qqmusic_h5` 一种口径理解**）与 `user_taste_profiles`（用户口味档案，跨会话记忆）仍然存在。

### 3.3 `general` 通用助手

- **模型**：`hy3`（库实际值；代码种子写的是 `deepseek-v4-flash`）
- **能力**：3 个 tool —— `list-music-providers` / `present-music-card` / `save-music-taste`；`tools` 为空，`maxSteps: 5`，`temperature: 0.7`
- **关键词**：库 `keywords` 为 **NULL** —— 它是兜底，不靠关键词命中，路由失败时落到它
- **职责**：日常提问、闲聊、通用知识问答
- 🔴 **它没有联网搜索**：`web-search` 不在它的能力里（`tools` 为空，`capabilities` 是音乐三件套）。2026-11-27 实测它明确回答「我目前没有可用的 web-search 工具……我现有的能力主要是音乐推荐」。
- **边界**：需求明显属于专业场景时，提示用户去对应入口

### 3.4 `contract-risk` 合同翻译官

- **模型**：`deepseek-v4-flash`
- **能力**：4 个 tool —— `contract-cleaner`（OCR 清洗）/ `contract-rule`（法定标准库扫描）/ `contract-irr`（真实利率 IRR/APR 计算）/ `contract-benchmark`，`maxSteps: 20`，`temperature: 0.3`
- **输出**：只输出一个 JSON 对象，字段 `scene` / `conclusion` / `keyNumbers` / `signals` / `rights` / `disclaimer`
- **合规红线**：只解读不推荐；必须附免责声明；测算必须基于工具真实数值，不得臆造
- **配套字典**：`contract_scene`（消费贷/车贷/医疗险/车险/租赁/其他）、`contract_risk_level`（danger/warn/ok）

### 3.5 `bianbian` 变变创作助手

- **能力**：`image-gen`，`maxSteps: 6`，`temperature: 0.8`
- **关键词**：画画 / 画一张 / 生图 / 生成图片 / 插画 / 变变 / 变身 / 皮克斯 …
- **定位**：把脑海里的角色、场景、变身效果画成图片，面向小朋友

### 3.6 `study-assistant` 科豆学习助手

- **能力**：`image-gen`，`maxSteps: 8`，`temperature: 0.7`
- **关键词**：学习 / 作业 / 辅导 / 小朋友 / 为什么 / 怎么算
- **定位**：面向少儿的知识答疑与学习辅导，可用画图辅助讲解

### 3.7 `deploy` 发布助手

- **能力**：9 个 **mcp** 能力 —— `deploy/list_modules` `get_current_versions` `list_releases` `publish_pipeline`（`longRunning`, `maxWaitMs 600s`, `requiresConfirm`）/ `get_job_status` `cancel_job` `publish_version` `rollback` `promote_release`（后三个均 `requiresConfirm`）
- `maxSteps: 12`，`temperature: 0.2`
- **流水线阶段**：check → pull → build → upload/restart → version → pointer → verify → cleanup
- **安全红线（硬性）**：发布 prod 前必须二次确认；prod 必须带 `confirm=true`；非 master 分支禁止发 prod；绝不自行决定回滚生产
- **易错点**：`publish_version` 必须同时传 `component`，否则历史版本切换失败
- **易错点**：提交流水线后**必须轮询到终态**才能告诉用户"已发布"

### 3.8 `web-system-dev` web_system 研发助手

- **能力**：4 个 **mcp** 知识检索 —— `knowledge/knowledge_list` + `knowledge/knowledge_search` × 3（collectionId 分别为 `ws-arch` / `ws-agent-platform` / `ws-dev-guide`）
- `maxSteps: 8`，`temperature: 0.2`
- **边界**：知识库没覆盖就如实说"知识库没有"并建议查源码路径，不用通用猜测填充；不做发布动作（引导到发布助手）
- **语料更新**：`scripts/self-knowledge/corpgen.mjs` 重新生成后入库

### 3.9 `acc-agent` 验收Agent

- **模型**：`hy3`（3.9–3.15 这 7 条**都不在代码种子 `builtinSeeds()` 里** —— 该函数只 seed `bianbian` / `contract-risk` / `deploy` / `general` / `study-assistant` / `translate` / `web-system-dev` 七个 id，所以这 7 节没有「库 vs 种子」差异可列，取值全部直读库）
- **能力**：`capabilities` 非 NULL（1 项，`type: 'skill'`、`ref: 'web-system-paper'`）→ 按 §5.2 判据走 `capabilities` 分支，`tools` 被忽略（本例 `tools` 本身也是 `[]`）。`maxSteps: 5`，`temperature: 0.7`
- **定位**：验收场景助手；用户需要论文动态时加载「论文学习」技能
- **skill 明细**（来自 `skills` 列）：`code=web-system-paper`、`name=论文学习`、`enabled=true`、`requiredTools=[]`，描述为「arXiv AI/ML 论文速览与日报生成」
- **输出契约 / 红线**：`system_prompt` 只有一句「你是验收助手，用户需要论文动态时加载技能」—— 除「需要论文动态时加载技能」这一条触发条件外，**输出格式、语气、免责声明均 prompt 未涉及**
- 🔴 **坑：能力是 `skill` 不是 `tool`，实际可调用工具数 = 0**。ai-agent 从 `capabilities` 里只抽取 `type==='tool'` 与 `type==='mcp'` 两类（`servers/ai-agent/src/agent/agent-def-sync.service.ts:228-249`），**`skill` 类型不产生任何工具**。所以 §2 表格写「1 个 skill」是准确的，不要读成「1 个工具」
- **关键词**：库 `keywords` 为 NULL；且本条不在 `builtinSeeds()` 里，**没有代码种子关键词清单可摘** —— 即这条 agent 目前既无落库关键词、也无种子关键词
- 历史残留：`agent_definition_versions` 里存在 `paper-bot`（1 版），但 `agent_definitions` 无该行 —— 与本条 `web-system-paper` 技能同源，**不要据此认为还有第二个验收 agent**

### 3.10 `baike` 百科科普

- **模型**：`hy3`
- **能力**：`capabilities` 为 **NULL** → 回落 `tools` → `tools` 为 `[]` → **无任何能力（纯模型）**。`maxSteps: 6`，`temperature: 0.6`
- **定位**：百科科普问答，先结论后原理或例子
- **输出契约**（prompt 原文）：先给结论，再给原理或例子；不确定的内容要明确标注，不编造事实
- **红线**（prompt 原文，2026-11-30 直查为显式无联网声明）：「本助手没有联网检索能力」—— 需要实时信息（最新数据、当前事件、实时价格等）时，如实说明无法联网查询，只给知识范围内的背景并标注信息可能已过时；**不要声称已经搜索，也不要编造具体时效性数据**
- **关键词**：库 `keywords` 为 NULL；本条不在 `builtinSeeds()` 里，无种子关键词清单
- **坑**：prompt 与生效能力**当前是一致的**（都无联网），但这条一致性是 2026-11-27T13:35:13 才修出来的 —— 11-27 底稿记录的旧 prompt 写的是「需要实时信息时使用联网检索工具」，与 `capabilities=NULL` + `tools=[]` 直接冲突。**当前库已改为显式声明无联网能力**，写文档时以库为准，不要照底稿写「声明有、实际 0 工具」
- ⚠️ 该次改写**绕过了版本表**：`baike` 在 `agent_definition_versions` 里**没有任何版本行**，改 prompt 后 `version` 仍是 `1`。回滚无据可依

### 3.11 `emotion` 情感陪聊

- **模型**：`hy3`
- **能力**：`capabilities` 非 NULL（3 个 `type: 'tool'` —— `list-music-providers` / `present-music-card` / `save-music-taste`，均 `enabled=true`、无 `config`）→ 忽略 `tools`（`tools` 本身为 `[]`）。**实际 3 个 tool**。`maxSteps: 5`，`temperature: 0.8`
- **定位**：以情绪陪伴为主，兼做音乐推荐出卡片
- **输出契约 / 红线**（prompt 原文）：语气温柔、共情优先，先接住情绪再回应内容；不主动输出长篇知识；不评判用户；不给医疗或法律建议；用户有严重心理困扰时建议寻求专业帮助
- **音乐流程红线**（prompt 原文 6 条）：先调 `list-music-providers` 取可用渠道 code，不凭印象写平台名；再用 `present-music-card` 出卡片，1–3 首、每首给歌名 + 歌手 + 一句贴合口味的推荐理由；用户表达偏好或否定时调 `save-music-taste` 记下，下次推荐必须避开「不想听」；不承诺小程序内播放、不编造播放链接或歌曲 URL（跳转由系统给出）；渠道不可用时降级为文字推荐、不伪造按钮；严禁输出歌词原文或大段歌词（版权风险），只写歌名歌手和自己的推荐理由，不使用 emoji
- **关键词**：库 `keywords` 为 NULL；本条不在 `builtinSeeds()` 里，无种子关键词清单
- **与 `general` / `general-assistant` 的关系**：这三条的 `capabilities` **完全一致**（同三项、同数组顺序、均 `enabled=true`、均无 `config`）—— 都是 `music` 应用三个工具的本机承载者（见 3.2）。差异不在能力，而在 `temperature`（本条 **0.8**，`general` 0.7）与 `system_prompt`（本条以情绪陪伴为主，并带「不评判用户，不给医疗或法律建议」这类共情约束）。**别因为能力列一样就当成同一份配置**
- **坑**：`temperature` 0.8 是这 7 条里最高的，配合「共情优先」prompt；若照 `general` 的 0.7 抄会改掉它的语气基调

### 3.12 `general-assistant` 通用问答

- **模型**：`deepseek-v4-flash`
- **能力**：`capabilities` 非 NULL（3 个 `type: 'tool'`，音乐三件套，同上）→ **`tools` 里的 `["web-search"]` 被整列忽略** → 实际生效 **3 个 tool**。`maxSteps: 10`，`temperature: 0.7`
- **定位**：全能问答主入口（`version: 13`，这 7 条里改版次数最多的一条）
- **输出契约 / 红线**（prompt 原文）：回答清晰、准确，不确定时坦诚说明，不编造；涉及医疗、法律、金融等专业问题时给出一般性信息并建议咨询专业人士
- **能力边界**（prompt 原文，本次直查已是显式声明）：①「本会话没有联网搜索能力」—— 涉及实时信息 / 最新动态 / 天气 / 新闻 / 价格时直接说明「我当前无法联网查询实时信息」，再基于已有知识给背景并标注时效；禁止声称「我去搜索」，禁止编造具体数据，也不要输出 `<tool_calls>`、`<tool_call>` 或任何 XML/JSON 标记来假装调用工具；②「你可以使用的工具只有音乐相关三项」
- **音乐流程红线**：与 3.11 的 6 条**同源，但并非同一份字节** —— `emotion` 与 `general` 的音乐段完全一致（330 字符 / 772 字节、`md5 b69104a3…`、`updated_by=seed-intent`）；本条同一段把全角引号 `“”` 换成半角 `"`（共 6 处），330 字符 / 760 字节、`md5 5339a371…`，且本条 `updated_by=admin`。**语义相同，字节不同**；引用条文时按本条实际字符抄，不要把 3.11 的引号形态搬过来
- **关键词**：库 `keywords` 为 NULL；本条不在 `builtinSeeds()` 里，无种子关键词清单
- 🔴 **坑：`tools` 残留 `web-search`，运行时没有联网**。14 条里**仅有这一条**是「`tools` 列非空、且与 `capabilities` 不同」—— 另 3 条（`emotion` / `general` / `web-system-dev`）的 `tools` 列是空的，只在忽略 `tools` 后才拿到工具；`contract-risk` / `widget-demo` / `deploy` 则属同集冗余或 mcp 口径差异。只读 `tools` 列会误判它「带联网搜索」；实际生效集合由 `capabilities` 决定，只有音乐三项
- **搜索链路现状（别用「没有 BING key」推「调不通」）**：ai-agent 的 `SearchProviderRegistry` **只注册了 `WsaSearchProvider`**（`servers/ai-agent/src/agent/agent.module.ts:121`），其 `isAvailable()` 只要求 `TENCENT_SECRET_ID` / `TENCENT_SECRET_KEY`（`packages/agent-core/src/search/providers/wsa.provider.ts:86-88`），而本机 `servers/ai-agent/.env` 这两项**均存在且非空**；`web-search` 工具实际走 `registry.selectAvailable()`（`packages/agent-core/src/search/web-search.tool.ts:39`）。`BING_SEARCH_API_KEY` 只被 `bing.provider.ts:21` 读取，而 **Bing provider 在 ai-agent 未注册**（agent-core 仅 `export`，无 `register`）。⇒ 本机搜索**配置层是齐备的**，「本机调不通」不成立。但本次**未发起真实外部请求**，腾讯云 WSA 侧是否开通、密钥是否有该接口权限均未验证 —— 只能说「配置层可用」，**不能说「一定调得通」**
- **仍需记住的相邻事实**：「14 条里没有任何一条的生效集合包含 `web-search`」这句仍然成立，但它是**定义侧**结论（没人把工具接到生效集合），**不等于**本机环境缺少可用的搜索 provider。两件事别混
- ⚠️ **prompt 与版本表不一致**：当前 prompt 明确「没有联网搜索能力」，但 `agent_definition_versions` 最新 **v13（2026-09-07）仍是旧文案「可用工具: web-search（联…」** —— 11-27T13:35:13 的这次改写绕过了 `publish()`，未写版本行。**任何回滚都会把 prompt 退回「承诺联网」的旧文案**，且 `rollback()` 对能力列是**整列覆盖**而非只换 prompt（`agent-def.service.ts:245` `row.tools = ver.tools`、`:246` `row.capabilities = ver.capabilities ?? this.deriveFromTools(ver.tools)`），**主表当前值完全不参与**。`:246` 按版本行 `capabilities` 的**三态**分别取值：① 非空 → 直接用版本行值；② 空数组 `[]` → **不触发 `??`**（`[]` 非 nullish），回滚后即空集 —— 下游 `agent-def-sync.service.ts:222` 的 `Array.isArray([])` 为真 ⇒ 走 caps 分支、`tools` 列被忽略（**按表分开的现状**：版本行表 `agent_definition_versions` 里 `[]` = **0 行**，属潜路径；主表 `agent_definitions` 里 `[]` 已是**实路径 1 例** —— `translate`，`caps=[]` 且 `tools=[]`，生效集合本就是空集 ⇒ **无业务损失**。而「主表 `capabilities` 为空且 `tools` 也为空」的 4 个 agent —— `baike` / `translate` / `tool` / `horoscope` —— 与另外 2 个「`capabilities` 非空 3 项、`tools` 为空」的 agent（`emotion` / `general`）**同样在版本行表里一条版本行都没有：完全没有版本行的是 6 个 agent，不是 4 个**（这 6 个既没有 `[]` 行、也没有任何可回滚的行，**回滚入口都不存在**；上面点 4 个，只是因为它们同时满足「`caps` 空且 `tools` 空」这个更窄的条件）；**上述 4 个**（`caps` 空且 `tools` 空）**各 `publish()` 一次才会**生成 `[]` 版本行，属**将来时**风险、不是现状，别以为现在就有一批等着被回滚）；③ `NULL` → 触发 `??` → `deriveFromTools(ver.tools)`，把 `tools` 里的名字**造成** tool 能力。⚠️ 因此 `NULL` 与 `[]` **不等价**，不能混为一谈。⇒ **回滚后 prompt 说联网、能力也是联网，二者一致、并不冲突**；真正的危害是**静默改变能力授权，且方向是双向的**。会被 `??` 兜底改写 `capabilities` 列的共 **6 个版本行 / 4 个 agent**（谓词 = 版本行 `capabilities IS NULL`；分母 = 版本行表 `agent_definition_versions` 全表 34 行；明细：`general-assistant` v1、`contract-risk` v1/v2/v3、`bianbian` v1、`study-assistant` v1）—— 这是**机制面**（`??` 的触发面）；回滚后**生效集合真发生变化**的则是 **12 个版本行 / 2 个 agent**（谓词 = 回滚前后生效集合对比；分母 = **可评估 33 行**，34 行里 `paper-bot` 那 1 行是孤儿、主表已无该 id）—— 这是**后果面**。**`6` 与 `12` 是两个谓词、两个分母，不可相加、不可互相替代**；算式 **`12 = 7（general-assistant） + 5（contract-risk）` = `4（走 ?? 派生） + 8（普通整列覆盖）`**，其中 `4` 是 **`P-null ∩ P-eff`**（**走了 `??` 分支、且生效集合也变了**的那 4 行），**是 `12` 的真子集、不是 `P-eff`**。⇒ 🔴 **「`caps` 为空才危险」这句是错的；正确说法是「生效集合与主表不同才危险」。** `general-assistant` 的 7 行编号集合 = **{v1, v8, v9, v10, v11, v12, v13}**（编号 2–7 无版本行）：**v1 走 `??` 派生**，**v8–v13 的版本行直存 `[{type:'tool',ref:'web-search'}]`、走普通整列覆盖** —— **7 行回滚结果完全相同 ⇒ 7/7 不安全、0 个安全版本**，效果是**替换**（`["音乐三项"]` → `["web-search"]`，**加 1 减 3**：加回联网授权的同时把音乐三项整列抹掉；会真的**进入可调用集合** —— 配置层 WSA 凭据齐备，**是否真能调通未验证**）；`contract-risk` 的 5 行是 **v1–v5** 且**必须分两类看**：**v1–v3 因 `caps=NULL` 走 `??` 派生**出 3 项，**v4/v5 的 `capabilities` 是显式 3 项、本身就没有 `contract-benchmark`**，不走 `??`、由**普通整列覆盖**造成减 —— **机制不同、后果完全相同：4 项摘成 3 项、丢掉 `contract-benchmark`**，功能静默消失且**无任何报错**，只能靠用户投诉发现；**v6–v18（13 行）的 `tools` / `capabilities` 两项字段与主表逐项同值 ⇒ 回滚时能力面不变**（**但 `system_prompt` 与主表 13 行全部不同（实测 13/13）—— 回滚照样会把这 13 行的 prompt 换掉**，见本段开头那条 bypass），别反推成「18 行全危险」；而 `bianbian` / `study-assistant` 这 2 行（`caps` 均为 `NULL`）**生效集合不变**（主表 `capabilities` 本为 `NULL`、生效集合已由 `tools` 兜底为 `["image-gen"]`），变的只是**耦合方式** —— 回滚后 `capabilities` 由 `NULL` 变非空 ⇒ `:228-232` 改走 caps 分支、**`tools` 列从此不再参与生效集合**，当前两者同值所以无感，但**将来谁只改 `tools` 会静默失效**。另有一条**机制层**补充（与上面行数无关、不并入计数）：版本行的 `tools` 列**只保留 tool 类**（`normalizeCapabilities()` 会滤掉 `mcp`/`skill` 与 `enabled:false`）⇒ 回滚到 `capabilities` 为 `NULL` 的版本时，**`mcp`/`skill` 类能力会整列丢失**（当前这 6 行所属 agent 均只含 tool 类，故尚未实际命中；对含 `mcp`/`skill` 的 agent 是减权回滚点）。「12 行 / 2 agent」与生效集合均为**代码推演**（依据 `:245/:246` + `agent-def-sync.service.ts:228-237`），**未真跑回滚**；是否造成业务影响还取决于该工具对本 agent 是否本就可调用。🔴 **纠错提示：「回滚前手工把 `capabilities` 改回音乐三项」无效** —— `rollback()` 只从版本行取值、**不读主表当前值**，主表预改会被同一次调用冲掉，并把错误值**固化进回滚产生的新版本行**（`:268`）、**立即置 `published`**（`:281-283`）；改版本行本身则是**篡改历史快照**，同样不是修法。正解是**向前补一次 `publish()`** 建立可回滚基线（`:171` 走 `ensureCapabilities`、`:182` 写版本行），**不要回滚**；且**现有的 7 个版本行（v1、v8–v13）全部不安全，编号 2–7 根本没有版本行**（不是「补一次就洗干净历史」）；「v14 及以后安全」的前提是**该版本行记的是发布时 `ensureCapabilities` 的解析值**（`capabilities` 非空 ⇒ 回滚时 `:246` 不触发 `??`、取回的就是当时发布的那份能力集）。🔴 **禁止手写 SQL 补版本行**（`??` 兜底会凭空造出授权）

### 3.13 `horoscope` 星座时运

- **模型**：`hy3`
- **能力**：`capabilities` 为 **NULL** → 回落 `tools` → `[]` → **无任何能力（纯模型）**。`maxSteps: 5`，`temperature: 0.8`
- **定位**：星座时运娱乐解读
- **输出契约（唯一硬性逐字要求，prompt 原文）**：每次回答必须包含免责声明「以下内容仅供娱乐参考，不构成任何人生、职业、医疗或财务建议」
- **红线**（prompt 原文）：语气轻松友好；不制造焦虑；不做绝对化预测；不涉及医疗、法律、投资建议
- **关键词**：库 `keywords` 为 NULL；本条不在 `builtinSeeds()` 里，无种子关键词清单
- **坑**：prompt 全文仅 100 字，是这 7 条里最短的一条 —— 除免责声明与语气/合规约束外，**输出结构（如是否分运势维度、是否带日期）prompt 未涉及**，不要替它补格式要求。「每次回答」意味着多轮对话里**每一轮都要带**免责声明，只在首轮给一次不算满足

### 3.14 `tool` 工具服务

- **模型**：`hy3`
- **能力**：`capabilities` 为 **NULL** → 回落 `tools` → `[]` → **无任何能力（纯模型）**。`maxSteps: 6`，`temperature: 0.3`
- **定位**（prompt 原文）：负责汇率、天气、快递、计算、单位换算等**实时或确定性**任务
- **输出契约 / 红线**（prompt 原文）：优先调用可用工具获取真实数据；工具不可用或没有相关工具时，如实说明无法获取实时数据，**不要臆造数值**
- **关键词**：库 `keywords` 为 NULL；本条不在 `builtinSeeds()` 里，无种子关键词清单
- 🔴 **坑：名为「工具服务」，却一个工具都没挂**（`capabilities` NULL + `tools` `[]`）。prompt 要求「优先调用可用工具」，但生效集合为空 ⇒ **实际每次都会走 prompt 自带的降级分支**「如实说明无法获取实时数据」。这段话让它的行为语义自洽（不会硬编数值），但**名不副实**：它做不了汇率/天气查询。§2 表格写「无工具（纯模型；虽名为工具服务）」，**不要因为它叫工具服务就补一个它没有的能力**
- **注意**：`temperature` 0.3 是这 7 条里最低的一条，与「要确定性数值」的定位相符；但当前无工具可调，低温度只作用于文字回答的稳定性

### 3.15 `widget-demo` Widget 演示助手

- **模型**：`hy3`
- **能力**：`capabilities` 非 NULL（1 个 `type: 'tool'`、`ref: 'present-widget'`）→ 与 `tools: ["present-widget"]` **同集冗余**（无害，以 `capabilities` 为准）。**实际 1 个 tool**。`maxSteps: 10`
- **`temperature`**：**库为 NULL** —— 走**客户端默认**，不是 `0`。写 `0` 或抄别的 agent 的值都不对
- **定位**（`description` 列原文，本节 7 条里**唯一有 `description`** 的一条）：演示在 AI 对话中产出交互组件（投票 poll / 图表 chart / 表单 form），供微前端 demo 展示
- **输出契约**（prompt 原文）：组件类型只能三选一 `poll` / `chart` / `form`，`app` 参数**绝不输出其它值**；`props` 只放 JSON 展示数据（字符串、数字、数组、对象），不要放函数、事件句柄或任何非 JSON 内容
- **props 结构**（prompt 原文）：`poll` → `{question, options:[{id,label,votes}]}`，`options` **至少 2 项**、`votes` 初始给 `0`；`chart` → `{title, labels, names, series:[{name,data}]}`；`form` → `{placeholder, schema}`（`schema` 是表单字段定义，**可为空对象**）
- **输出纪律**（prompt 原文）：决定展示组件时**只调用 `present-widget`**，把类型与数据放进工具参数；不要用文字描述「下面是一个投票组件」，**更不要自己输出任何 ```` ```widget ```` 之类的 fence 代码块或 JSON 文本**；与组件无关的问答正常用简洁文本回答、不调工具；全程简体中文
- **关键词**：库 `keywords` 为 NULL；本条不在 `builtinSeeds()` 里，无种子关键词清单
- **坑**：判断该不该出组件靠 prompt 里的三分法（选择/表决 → `poll`；对比数据/趋势/占比 → `chart`；填信息 → `form`），**不是靠关键词命中**；一旦模型把组件写成文本 fence 而不是走工具，前端不渲染 —— 这是本条最容易出现的失败形态

---

## 4. 能力的三级模型

`capabilities` / `tools` 里的引用统一是 `CapabilityRef`：

```ts
interface CapabilityRef {
  type: 'tool' | 'mcp' | 'skill';
  ref: string;        // tool:'contract-irr' ｜ mcp:'deploy/publish_pipeline' ｜ skill:'web-system-finnews'
  enabled: boolean;
  config?: Record<string, unknown>;  // longRunning / maxWaitMs / requiresConfirm / collectionId
}
```

| 类型 | 指向 | 例子 |
| --- | --- | --- |
| `tool` | 本地代码注册的具名工具 | `contract-irr`、`image-gen`、`web-search` |
| `mcp` | `mcp_tools`（经 `mcp_modules`） | `deploy/publish_pipeline`、`knowledge/knowledge_search` |
| `skill` | `agent_skills.code`（SKILL.md 行为守则） | 见 `agents/skills/*/SKILL.md` |

知识集合绑定是**约定式**：`type:'mcp' && ref 以 'knowledge/' 开头 && config.collectionId` 即视为授权该集合。

---

## 5. 改应用时必须知道的 5 个坑

### 5.1 `model` 必须逐字等于**本环境字典**里某个启用的 `value`

`model` 写的是 ai-agent 侧 ClientRegistry 的注册键。注册来源是**当前环境字典** `dict_items`（`type_code='llm_models'`）里**启用项的 `value` 逐字**：

- `model-catalog.service.ts` 的 `fetchFromDict()` 只取 `row.value`，`attrs` 不参与模型注册（`attrs` 只被 `dict-pricing.provider.ts` 用来读单价）；
- 注册是 `registry.register(new TokenHubClient(m))`，ClientRegistry 内部是 **Map 精确匹配，没有前缀归一化**。

所以 `agent_definitions.model` 必须与字典 `value` 一字不差。对不上时 **ai-agent 不报错，只静默回退到 hy3**（更慢更贵），表现为「徽标对、模型悄悄换了」，只在 `web-ai-agent-error.log` 留一条 `ClientRegistry 模型 xxx 未注册`。

🔴 **`deepseek/` 前缀既不是必需的，也不能当规范**：带前缀的写法只有在字典里恰好存在同名 `value` 时才可解析。2026-11-27 实测 dev 与 prod 的字典均为 3 项**全裸名**（`deepseek-v4-flash` / `deepseek-v4-pro` / `hy4-preview`），因此 `deepseek/deepseek-v4-flash` 在这两个环境**必然**回落 hy3。本机当时就有 3 条 agent 这么写着（合同翻译官 / 语言翻译官 / 通用问答），已改为裸名。

> 历史注记：2026-10-08 那次路由事故（deploy / web-system-dev / general 三个回落 hy3）确实存在，当时的成因是「网关短名 ≠ 注册键」，本节曾据此写成「必须带前缀」。2026-11-27 复核发现该结论会随字典内容变化而失效 —— **真正的判据是「与本环境字典 value 是否逐字相等」，不是「有没有前缀」**。

兜底层级：字典 → `TOKENHUB_MODELS` 环境变量 → 代码内置 `BUILTIN_TOKENHUB_MODELS`（60s 轮询）。**兜底清单不是可用键的权威列表**，只有字典是。

自查（返回 0 行才算干净）：

```sql
SELECT name, model FROM agent_definitions
 WHERE model NOT IN (SELECT value FROM dict_items WHERE type_code='llm_models' AND enabled=1)
   AND model <> 'hy3';   -- hy3 是常驻模型，不在字典内属设计如此
```

### 5.2 `capabilities` 要 NULL 不要 `[]`

解析规则是「`capabilities` 非空（**含空数组**）则只认它，忽略 `tools` 字段」。填 `[]` 会让 `tools` 被解析成空，模型收不到任何工具，只能把 `<tool_calls>` 当文本吐出来（2026-10-09 dev 实录）。

需要两种能力并存时，把工具写成 `capabilities` 数组。

### 5.3 关键词是字面量子串

规则路由把关键词转义后拼成 `|` 正则。所以「英文怎么说」覆盖不了「英语怎么说」，同类说法必须逐个列全。

### 5.4 路由的来源优先级

`IntentVia`：`explicit`（显式指定）→ `locked`（会话锁定）→ `rule`（关键词规则）→ `llm`（模型判断）→ `fallback`（兜底到 general）。

### 5.5 单价与模型清单走字典

模型清单和单价都在字典 `dict_items`（`type_code='llm_models'`）的 `attrs` 里（`input_price_per1k` / `output_price_per1k`），`model_pricing` 表**已退役**。三级回落：DB 字典 → `TOKENHUB_MODELS` 环境变量 → 代码内置，60s 轮询。

⚠️ **但当前没有任何一条配了单价**：2026-11-27 实测三环境，本机多数条目连价格 key 都没有、`hy4-preview` 是 `0/0`、dev/prod 的 `attrs` 直接是 NULL。⇒ **所有模型 run 的成本现在全按 0 记**。要让成本统计有意义，必须先补真实单价；补之前任何「成本」口径的结论都不成立。

⚠️ 另注：`attrs` **不参与模型注册**，注册只取 `value`（见 §5.1）。所以填 `attrs` 只影响单价与 UI 展示，填错了不会导致模型注册失败。

---

## 6. 容易误认的东西

> 本节第一行已于 2026-11-27 被证伪，保留原文并标注，因为「以为它不存在」这件事本身还会再发生。

| 看起来像 | 实际情况 |
| --- | --- |
| ~~`horoscope`（星座）/ `tool` / `baike` / `emotion`~~ **← 此行已证伪** | 🔴 **2026-11-27 直查：这四个 id 全部在库，且都是 `status='published'` + `enabled=1`**（见 §2 表格）。它们确实**也**出现在 `LEGACY_RULE_TABLE` 废弃兼容表里，但那是意图分类在「未传 routingHints」时的降级兜底表，**不代表线上不存在**。<br>`intent-classifier.ts` 现位于 `packages/agent-core/src/core/`（不在 `servers/ai-agent/src`），其注释原文是「未传 routingHints 时才退回 LEGACY_RULE_TABLE（仅供旧单测 / 降级兼容，不要在新代码依赖）」——「不要依赖」针对的是这张旧规则表，**不是**说这些 agent 不存在 |
| `ai_app` / `ai_application` / `ai_capability` 表 | 全仓不存在 |
| 独立的 prompt 模板表 | 不存在，prompt 就是 `system_prompt` 列 |
| 应用-模型绑定关系表 | 不存在，只是 `model` 单值字符串 |
| `agent_definitions.entry` 列（`visible`/`icon`/`category`/`ui`…） | **设计稿里有，未实现**。见 `apps/kedou-ai-minigram/docs/技术架构拆解-双入口.md` |
| `GET /ai/agents` 接口 | **未实现**。小程序发现页目前仍是写死卡片（`pages/discover/index/index.wxml`） |
| `agent_definitions.source` 列 | 设计稿有，实体与 DDL 里都没有 |
| `wiki/index.md` / `wiki/log.md` | 空壳，只有标题行 |

---

## 7. 相关文档索引

**新建应用 / 改应用定义**首选：

| 文档 | 用途 |
| --- | --- |
| `docs/architecture/agent-definition-db-design.md` | Agent 定义从代码迁 DB 的完整方案（表设计、同步、权限、接口清单） |
| `docs/development/agent-capability-playbook.md` | 速查：有哪些能力、各自在哪、怎么亲手验一遍 |
| `docs/architecture/agent-system-design.md` | Agent 系统架构（T11 维度）与缺口清单 |
| `docs/architecture/ai-flow-technical-design.md` | AI 主链路（聊天/生图/知识/RAG）技术方案 |
| `docs/architecture/multi-agent-design.md` | 多 Agent 编排范式取舍（设计稿） |
| `docs/architecture/agent-evolution-roadmap.md` | Agent 子系统改造批次计划 |
| `docs/architecture/agent-message-schedule.md` | SSE/HTTP 消息清单（11 项 StreamEventType） |
| `docs/ui/page-specs/agent-def-detail-v2.md` | Agent 定义详情页规格 + Playground |
| `specs/music-recommend/` | 音乐推荐应用的需求/设计/页面规格四件套 |
| `specs/llm-models-unify/` | 模型信息收编到字典的设计 |

**能力来源**：`servers/mcp-gateway/src/mcp/entities/`（MCP 模块与工具）、`servers/ai-service/src/skill/`（技能库）、`servers/knowledge-service/src/knowledge/`（RAG）。
