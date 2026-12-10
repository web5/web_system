# 记账小程序 · 技术方案（design）

> 状态：实施中 ｜ 2026-12-09
> 关联代码：`servers/ai-service/src/ledger/`（后端模块）· `apps/kedou-ai-minigram/`（`packageLedger/` 分包 + `services/ledger.ts`）· `migrations/0032~0034` · `servers/gateway`（**零改动**）
> 上游：需求判据见 `requirements.md`；接口形状见 `api-design.md`
> 性质：**规格追认**，不是新设计 —— 三端代码、3 个迁移、14 屏原型、18 条口径都先落地了，本文件把它们收敛成「一处可读的怎么做」
> 效力范围：所有「已落地」结论只到**本地运行态 / 单测**；dev/prod **无** ledger 路由（`code 4040`）。本文件**不声明**上线 / 发布 / 验收通过

---

## 0. 一句话方案

**端侧只负责「收音 + 组装 + 展示」，解析与判定全在服务端纯函数**：录音 → ASR → agent final JSON → `POST /api/ai/ledger/normalize`（纯计算，不落库）→ 14 屏状态机里的确认卡 → 用户确认 → `POST /api/ai/ledger/entries`（单笔）或 `/entries/batch`（1..5 笔事务）落库。幂等分两层：**行级 `clientId` + 批次级 `batchId`**；批次唯一性由 `ledger_batches` 主键承载，`ledger_entries` 上的批次索引**必须**是普通索引。

---

## 1. 目标与非目标

目标与非目标见 `requirements.md` §1（G/NG 已在那边编号，本文不重写）。本文只承诺四件事（对应批 2 的四项缺口）：

| # | 本文要交付的 | 落在 |
|---|---|---|
| 1 | **单一状态机**：14 屏 × 状态 × 触发 × 下一状态 × 失败降级，收敛到**一处**（此前只散在原型决策记录/1780 行 HTML 里） | §3 |
| 2 | **全局数据模型**：0032 → 0033 → 0034 的**最终形态**（任何单份历史契约都不含最终态） | §4 |
| 3 | **接口全景与码表**：不当第二真源，交叉引用 `api-design.md` | §5 |
| 4 | **分期**：按**实际** M0 / L2 / P1 三批写，并显式标出与 PRD K1–K7 的差异（**K6 改删未实现**） | §6 |

---

## 2. 现状基线（代码为真相源，逐项一手）

| 层 | 现状 | 位置 |
|---|---|---|
| DB | `ledger_entries`（0032 建 21 列 + 0033 加 `batch_id` = **22 列**）、`ledger_batches`（0034 建，PK `(user_id, batch_id)`） | `migrations/0032…0034` |
| 后端 | `@Controller('ai/ledger')` 6 条路由、类级 `@UseGuards(AuthGuard)` + `@UseFilters(LedgerHttpStatusFilter)` | `ledger.controller.ts:117-122` |
| 后端纯函数 | 归一化 1010 行（金额 / 日期阶梯 / 类目 / 意图），**零 IO** | `ledger-normalize.ts` |
| 后端常量 | 四字符串上限唯一真源 `note 30 / rawText 255 / modelId 64 / agentDefId 32` | `ledger-field-limits.ts` |
| 端侧 | 分包 `packageLedger`：`pages/ledger/{index,list,statistics}`，已注册 `app.json:60-66` | `app.json` |
| 端侧 | `services/ledger.ts`（16KB）：API 封装 + `uuidV4` / `yuanToCents` / `centsToYuan` / `isMs` / `formatPeriodDay` / `buildCreateEntryDto` / `buildBatchDto` / `normalizeListResponse` / `normalizeSummaryResponse` | `services/ledger.ts` |
| 端侧 | **无** `cn-number.ts` / `ledger-parse.ts` —— PRD K1/K2 计划的前端纯函数**未按该形态落地**，金额/时间解析全在服务端 | 见 §6.2 |
| 原型 | 14 屏，`Proto: cad0a530…` + `Design: pass` | `docs/ui/prototypes/ledger-minigram-原型稿-2026-12-09-v2.html` |

---

## 3. 单一状态机（14 屏）

> **本节是「屏与状态」的唯一出处。** 原型决策记录只作历史记录，`requirements.md` 只引用本节，`page-spec` 若补齐须与本表 1:1 对齐。
> 屏 id 以**原型 HTML 实际 `id="screen-*"` 为真相源**（注册表 `DEMO.screens` 与之 14:14 对应）。⚠️ `设计决策记录-v2.md:34` 列的 key 与 HTML 实际 id 有 2 处不一致（记录写 `discover`/`card`，HTML 实际为 `ledger`/`record`；记录漏 `edit`）—— 以 HTML 为准，偏差已在任务产物报备，**不改原型记录**。

### 3.1 状态收敛口径

| 维度 | 取值 | 来源 |
|---|---|---|
| 屏级状态（整屏切换） | `normal` / `loading` / `empty` / `error` / `forbidden` | 仅 `ledger` 屏使用；CSS `[data-demo-state="…"]` + `.only-*` 分支块（原型 `:370-378`） |
| 屏内子态（同屏分支） | `unclear` / `offline` / `scope` / `scope-ok` / `system` | `fail` 屏（unclear/offline）、`auth` 屏（scope/scope-ok/system），原型 `:381-388` |
| 角色 | `member`（已登录）/ `guest`（401 登录态失效） | `html[data-demo-role]`（原型 `:416-417`，`data-need-role` 控制元素显隐） |
| 未用 `forbidden` 作为独立权限态 | `guest` 走 `login-gate` 兜底 + `ledger` 屏的 `forbidden` 子态 | 本功能**无权限角色**差异（只有「登录/未登录」），不杜撰权限态 |

> 🔴 为什么把「屏级状态」与「屏内子态」分开：`fail` 与 `auth` 是同屏多因（不是两屏），若按「每因一屏」拆会把 14 屏膨胀成 19 屏，且与原型 DOM 不符。收敛原则 = **DOM 有多少个 `.screen` 就有多少行主表**，屏内分支进「子态」列。

### 3.2 主状态机表（14 行，一行一屏）

| # | 屏 id / 注册 key | 组 | 可用状态 | 主要触发 → 下一状态 | 失败降级 | 对应 R |
|---|---|---|---|---|---|---|
| 1 | `screen-ledger` / `ledger`（S1 账本页） | 主路径 | `normal`·`empty`·`loading`·`error`·`forbidden`(guest) | 点悬浮麦克风 → #2；点 `＋` → #8；下拉刷新 → `loading` → `normal`/`empty` | `error`（列表加载失败）→ 屏内「重试」留在本屏；`401` → `forbidden` + login-gate；语音不可用 → 麦克风置灰（不隐藏 `＋`） | R01 R04 R12 R13 R14 R19 |
| 2 | `screen-record` / `record`（S2 录音中） | 主路径 | `normal`（+ 内嵌「被打断」中断层） | 松手 → #3；`✕ 取消` → #1；被打断（来电/切后台）→ 中断层 | 中断层：「这句**没记上**」+ 「手动记 / 重说」；**不承诺**保留音频、不承诺自动重传 | R01 R06 R15 R16 |
| 3 | `screen-recognizing` / `recognizing`（S3 识别中） | 主路径 | `normal` | 识别成功 → 按 draft 分流 #4 / #4b / #4c / #7；`‹` → abort 回 #1 | ASR 空 / 无金额 → #9(`unclear`)；网络错误 → #9(`offline`)；`code 5000` 未配置 → #12 | R01 R06 R16 R14 |
| 4 | `screen-confirm` / `confirm`（S4 确认卡 high） | 主路径 | `normal` | 「记上了」→ #1（列表顶部插入 + 高亮 1.5s）；关闭抽屉（有未存改动二次确认）→ #1 | `4000` → #9(`unclear`) 或留屏给「重说」；`4010` → #14；`4090` → 留屏可重试 | R02 R07 R08 R12 |
| 4b | `screen-confirm-month` / `confirmMonth`（S4b 只说月份） | 主路径 | `normal` | 选日 → 主按钮 enable → 提交 → #1 | `occurredAtMs=null` 时**主按钮 disabled**，不编日期 | R08 |
| 4c | `screen-confirm-nodate` / `confirmNodate`（S4c 日期未识别） | 主路径 | `normal` | 选日期 / 「就记今天」→ 提交 → #1；「改成手动输入」→ #8 | 日期精度 `none` 时金额与分类**照抽、整笔不丢** | R08 |
| 5 | `screen-multi` / `multi`（S5 多笔确认） | 分支 | `normal` + 空态（都删完了） | 「全部记上（N≤5）」→ #1；「重说」→ #2 | **>5 笔只记前 5 笔**并告知「另外还有 N 笔没记」；全部删完 → 空态「没有要记的就不提交空账」 | R11 |
| 6 | `screen-manual` / `manual`（S6 手动输入） | 分支 | `normal` | 保存 → #1 | 手输入口**常驻可见**（任何态都可进），不是失败态专属出口 | R03 R04 R06 R14 |
| 7 | `screen-fail` / `fail`（S7 没听清 / 网络断） | 异常 | `unclear`·`offline`（默认 `unclear`） | 「重说」→ #2；「手动记」→ #8 | 文案**必须**区分「没听清」与「网络断」：前者暗示环境，后者不承诺保留临时文件、不承诺自动重传 | R03 R06 |
| 8 | `screen-auth` / `auth`（S8 权限被拒 · 三因分流） | 异常 | `scope`·`scope-ok`·`system`（默认 `scope`） | `scope` →（去设置）→ `scope-ok`（`onShow` 复查已授权）→ 「按住说」→ #2；`system` → 只给「先手动记」 | `scope` 下**不再重复弹窗**（系统不会二次弹）；`system` 层不给假按钮（微信无权改系统权限） | R15 |
| 9 | `screen-privacy` / `privacy`（S11 隐私授权） | 异常 | `normal` | 「同意并继续」→ #2；「不同意，先手动记」→ #8 | 不同意也能用（手动记），不设死路；本屏是提审材料，**只承诺「上传用于识别」**，不承诺删除（端侧 `unlink` 未落地，承诺会变成假话） | R04 R16 R17 |
| 10 | `screen-unavailable` / `unavailable`（S9 服务不可用） | 异常 | `normal` | 「先手动记」→ #8 | 进页面先打 `GET /api/ai/asr/health`，`configured=false` 或请求失败 → 麦克风**直接置灰**，不让用户按了才报错；不向用户展示 `5000` / 未配置原文 | R14 |
| 11 | `screen-edit` / `edit`（S10 改/删） | 分支 | `normal` | **无后端可达路径**（见 §3.4） | 屏内有「保存 / 删除这一笔」按钮，但**无对应接口** ⇒ **不可达**，属原型展示屏 | **R20（未落地）** |
| 12 | `screen-expired` / `expired`（S12 登录已过期） | 异常 | `normal` | 「重新登录 · 重说」→ #2；「先手动记」→ #8 | 文案为「这句**没记上**。重新登录后请**重说一次**」——即 **401 后不自动续传**（与 R05 的「自动续传一次」不一致，见 §9 缺口 G-2） | R05 |

**主链路（linear）**：`#1 → #2 → #3 → #4/#4b/#4c/#7 → #1`，任一环节的「手动记」都通向 `#8 → #1`。

### 3.3 关键转换的判据锚点（状态怎么判，不靠感觉）

| 转换 | 判定锚点（可查） | 依据 |
|---|---|---|
| #1 → #2 | `wx.getSetting` `authSetting['scope.record']`；首次 → 先 #9(privacy) | 原型 S11 / S8 注释 |
| #3 → #4 vs #4b vs #4c vs #7 | ① `draft.intent`（`record`→#4；`multi`→#5）② 单笔 `occurredAtMs === null` 且月级 → #4b ③ `dateResolved=false` / 精度 `none` → #4c ④ 无金额或空 entries → #7(`unclear`) | `ledger-normalize.ts` `NormalizedEntry`（`occurredAtMs`/`dateResolved`/`future`） |
| #4b 主按钮 disabled | 屏上日期行只能是「N月 · 哪天？」，选日后才 `removeAttribute('disabled')`；落库用**点选那天**，不是 1 号 | 原型 `confirm-month` 注释 |
| #3 → #7(`offline`) vs #7(`unclear`) | 网络/上传抛错（非 4xx）→ `offline`；ASR 返回空 / 无金额 → `unclear` | 原型 S7 两态注释 |
| #8 三因分流 | `scope.record === false` → `scope`；`onShow` 复查 `=== true` → `scope-ok`；`openSetting` 里**没有**麦克风项 → `system` | 原型 S8 三态注释 |
| #10 置灰 | `GET /api/ai/asr/health` 的 `configured === false` **或**请求失败 | R14 判据 |
| #12 vs #1(`forbidden`) | 上传时 token 过期（`401`/`4010`）→ #12；**进页面时**就未登录 → #1 `forbidden` | 两屏语义不同：一个是「这句没记上」，一个是「整页不可用」 |

### 3.4 S10「改/删」屏的处置（**必读，防误判**）

| 项 | 事实 |
|---|---|
| 原型里有这一屏 | `screen-edit`，含「保存」「删除这一笔」两个按钮，属「分支」组 |
| 后端有没有接口 | **没有**。`ledger.controller.ts` 全文只有 6 条 GET/POST，无 `PATCH`/`PUT`/`DELETE` |
| 结论 | S10 是**无后端可达路径的原型展示屏**。`requirements.md` 的 R20 记「未落地」、NG-1 记「不做」，**与此一致** |
| 🔴 禁止 | 不得据「原型有这一屏」反推「改删已实现」，也不得为了让它可达而顺手补删除接口（撞 `ledger_batches` 批次语义、`summary` 口径、`deleted_at` 与两个索引的关系，三者均未设计） |
| 若真要立项 | 另开 feature；先解决上述三件事，再谈接口 |

### 3.5 与 `requirements.md` 的 R 编号对应（一张反向表）

| R | 主要承载屏 | R | 主要承载屏 |
|---|---|---|---|
| R01 主链路 | #1 #2 #3 #4 | R11 批量事务 | #5 |
| R02 四字段可编辑 | #4 #4b #4c | R12 金额零误差 | #1 #4 |
| R03 解析失败不造假 | #3 #7 #8(manual) | R13 越权隔离 | 全部（`401` → #1 `forbidden` / #12） |
| R04 首用无断点 | #1(`empty`) #9 #8 | R14 ASR 未配置降级 | #10 #1（置灰） |
| R05 登录失效分流 | #12（**现状为重说，非续传**，见 G-2） | R15 录音权限拒绝 | #8 |
| R06 弱网可用 | #7(`offline`) #2 中断层 | R16 端侧不留音频 | #2 #9 |
| R07 金额矩阵 | #4 | R17 服务端不落盘 | #9（提审口径） |
| R08 时间阶梯 | #4 #4b #4c | R18 原文不泄露与字段上限 | #4 #1（列表不出原文） |
| R09 单笔幂等 | #4（提交） | R19 零回归 | 全部（不新增入口错位） |
| R10 批次幂等 | #5 | R20 改/删 | **#11（不可达）** |

> 屏编号 `#n` 指 §3.2 主表首列。

---

## 4. 全局数据模型

> 🔴 **任何单份历史契约都不含最终形态** —— S1 契约只写 0032、0033 只加列、0034 只建表降索引。本节是三者合并后的**唯一一处**最终态。DDL 真源仍是迁移文件（`synchronize: false` 下只有迁移作数）。

### 4.1 `ledger_entries`（22 列，逐列）

| # | 列 | 类型 | 可空 | 默认 | 说明 | 来源 |
|---|---|---|---|---|---|---|
| 1 | `id` | `BIGINT UNSIGNED` | 否 | auto_increment | 主键 | 0032 |
| 2 | `user_id` | `VARCHAR(64)` | 否 | — | 归属，**只取自 token**（`varchar(64)` 非 `bigint`，仓库口径） | 0032 |
| 3 | `client_id` | `VARCHAR(64)` | 否 | — | 端侧 uuid v4；单笔幂等键 | 0032 |
| 4 | `batch_id` | `VARCHAR(36)` | **是** | `NULL` | 批次幂等键；**单笔接口写 `NULL`**；**不进列表出参** | 0033 |
| 5 | `direction` | `ENUM('expense','income')` | **是** | **无 DEFAULT** | 可空列 + 表级 `CHECK (direction IS NOT NULL)` 真拦 | 0032 |
| 6 | `amount_cents` | `INT UNSIGNED` | 否 | — | 整数分；**`0` 合法**；DTO 上限 `1e8`（100 万元） | 0032 |
| 7 | `category_code` | `VARCHAR(16)` | 否 | `'other'` | 10 个码；白名单外由 normalize 回落 | 0032 |
| 8 | `note` | `VARCHAR(60)` | 否 | `''` | 🔴 **列宽 60 是余量，业务上限 30**（`ledger-field-limits.ts`） | 0032 |
| 9 | `occurred_at_ms` | `BIGINT` | 否 | — | 账目发生时刻 UTC epoch **ms**；基准=录音时刻 | 0032 |
| 10 | `tz_offset_min` | `SMALLINT` | 否 | `480` | 记账时本地时区偏移，月/日聚合用 | 0032 |
| 11 | `source` | `ENUM('voice','manual')` | 否 | `'voice'` | 列默认 `voice`；**业务默认 `manual` 在 DTO**（两处不同源，勿混） | 0032 |
| 12 | `parse_path` | `ENUM('rule','llm','manual')` | 否 | `'manual'` | 列默认 `manual`；业务默认 `rule` 在 DTO | 0032 |
| 13 | `asr_channel` | `ENUM('self','none')` | 否 | `'none'` | `self` = 自建 ASR | 0032 |
| 14 | `raw_text` | `VARCHAR(255)` | 否 | `''` | ASR 原文；**仅纠错调优，不进任何出参**（PRD V15 的 60 已作废） | 0032 |
| 15 | `agent_confidence` | `FLOAT` | 是 | — | 0~1；**float 非 DECIMAL**（DECIMAL 会被 mysql2 读成 string，比对静默错） | 0032 |
| 16 | `client_ts` | `BIGINT` | 是 | — | 端侧按下录音时刻（跨零点基准，与 `occurred_at_ms` 职责分离） | 0032 |
| 17 | `model_id` | `VARCHAR(64)` | 否 | `''` | 配置模型裸名（配置值，非实跑值） | 0032 |
| 18 | `fallback_used` | `TINYINT(1)` | 否 | `0` | `1` = 实际回落；此时 `model_id` 不作为「由该模型生成」的证据 | 0032 |
| 19 | `agent_def_id` | `VARCHAR(32)` | 否 | `''` | 固定 `ledger`；业务默认 `'ledger'` 在 DTO | 0032 |
| 20 | `created_at` | `DATETIME(6)` | 否 | `CURRENT_TIMESTAMP(6)` | 落库时间（**不是** `occurred_at_ms`） | 0032 |
| 21 | `updated_at` | `DATETIME(6)` | 否 | `CURRENT_TIMESTAMP(6)` on update | 同上 | 0032 |
| 22 | `deleted_at` | `DATETIME(6)` | **是** | `NULL` | 软删；所有查询强制 `IS NULL`。**本产品不提供 DELETE**，列保留供未来 | 0032 |

**没有** `date_precision` 列：日期精度（`day`/`month`/`none`）是 **draft 层中间态，用完即弃**。建了会把月级当「本月同日」，是静默错账。

### 4.2 `ledger_batches`（批次身份表，0034）

| 列 | 类型 | 说明 |
|---|---|---|
| `user_id` | `VARCHAR(64)` | PK 第 1 列 |
| `batch_id` | `VARCHAR(36)` | PK 第 2 列 |
| `created_at` | `DATETIME(6)` | 默认 `CURRENT_TIMESTAMP(6)` |

- **PRIMARY KEY `(user_id, batch_id)`** —— 批次级唯一性的**唯一** DB 载体。
- 🔴 **只写不读**：服务层只在 `insertBatchTx` 事务内 `insert` 一行；幂等重放走 `findByBatchId`（查 `ledger_entries`），**不查本表** ⇒ 本表**不是**第二事实源。
- 镜像纪律：entity 的 `@PrimaryColumn` 必须显式 `length: 64 / 36`（TypeORM 默认 255，会让首启 `synchronize` 下发 `CHANGE user_id`）；任何列**不写 COMMENT**。

### 4.3 索引现状与 0032→0033→0034 的最终形态

| 对象 | 最终形态 | 迁移 | 说明 |
|---|---|---|---|
| `PRIMARY` | `ledger_entries(id)` | 0032 | — |
| `uniq_ledger_user_client` | **UNIQUE** `(user_id, client_id)` | 0032 | 🔴 **未降级** —— 单笔幂等的 DB 载体 |
| `idx_ledger_user_batch` | **普通索引** `(user_id, batch_id)`（`NON_UNIQUE=1`） | 0034 ②-a + ②-b | 🔴 **是「批次」那条被降级，不是「单笔」那条** |
| `idx_ledger_user_time` | 普通 `(user_id, occurred_at_ms)` | 0032 | 列表按时间排序/过滤 |
| `idx_ledger_user_cat` | 普通 `(user_id, direction, category_code)` | 0032 | 汇总/筛选 |
| `chk_ledger_direction_not_null` | `CHECK (direction IS NOT NULL)` | 0032 | 防 MySQL 隐式取首值 `expense` |
| `ledger_batches` PK | `(user_id, batch_id)` | 0034 ① | 批次唯一 |

**演进链（最终态的由来）**

```
0032  建 ledger_entries（21 列）
      └─ 只有 uniq_ledger_user_client（单笔幂等）
      └─ 无 batch_id ⇒ 批量接口的幂等实际只按 clientId（换一组新 clientId 重放 = 再记一批）
                 ↓
0033  加 batch_id VARCHAR(36) NULL
      + UNIQUE KEY uniq_ledger_user_batch (user_id, batch_id)
      └─ 🔴 缺陷：每笔明细写同一个 batch_id ⇒ N≥2 笔的第 2 行必 1062 ⇒ 整批 ROLLBACK
                 ↓
0034  ① 建 ledger_batches，PRIMARY KEY (user_id, batch_id)   ← 唯一性落到「批次」
      ②-a DROP INDEX uniq_ledger_user_batch（当且仅当它是 UNIQUE）
      ②-b ADD INDEX idx_ledger_user_batch（当且仅当它不存在）
      └─ 最终态见上表
```

#### 🔴 `0033` 已作废，**不许再执行**

**不是「0033 写错了」，而是「0033 的幂等判断会让它在 0034 之后重新作恶」**：

| 事实 | 依据 |
|---|---|
| 0033 的判存条件查的是**索引名** `uniq_ledger_user_batch` 是否存在 | `0033_ledger_entries_batch_id.sql`（`INDEX_NAME = 'uniq_ledger_user_batch'`） |
| 0034 把这个名字的索引 **DROP** 了，改名新建的是 `idx_ledger_user_batch`（**不同名**） | `0034…sql` ②-a / ②-b |
| ⇒ 在 0034 之后再跑 0033，判存结果为「不存在」⇒ 它**会重新 ADD UNIQUE KEY `uniq_ledger_user_batch`** | 两支迁移的可重复执行写法（information_schema 判存 + PREPARE） |
| 后果 | 唯一索引回归 + 与 `idx_ledger_user_batch` 并存 ⇒ **批量 2 笔以上第 2 行 1062 ⇒ 整批回滚**，即 0034 修的就是这个 |

> 一次性重放脚本若按「0032 → 0033 → 0034」顺序全量执行是安全的；**单独/重复执行 0033 不安全**。凡写「重置本地库」的文档，必须显式跳过已执行过的 0033，或写成「0032 → 0034」（0033 的 `batch_id` 列已被 0034 假定存在——故 0034 不能单独替代 0033，正确顺序仍是 0032→0033→0034，只是 **0033 只跑一次**）。

**执行后自检（0034 文件末注释给出，人工核对，不入迁移）**

```sql
SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
  FROM information_schema.STATISTICS
 WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ledger_entries'
   AND INDEX_NAME IN ('uniq_ledger_user_batch','idx_ledger_user_batch');
-- 期望：(user_id,batch_id) 上恰 1 条索引且 NON_UNIQUE=1；出现 2 条即 FAIL
```

- 迁移执行**不用** `apply-migrations.sh`（脚本有假读数，K-17）：假读数会让「执行了」与「执行成功」脱钩。

### 4.4 幂等键的三元关系（最容易写错的一处）

| 键 | 载体 | 粒度 | 撞键后果 |
|---|---|---|---|
| `clientId` | `uniq_ledger_user_client` **UNIQUE** | **一行** | 恒返既有行 + `idempotentHit=true`，零新增 |
| `batchId` | `ledger_batches` **PK `(user_id, batch_id)`** | **一批** | 恒返首批（**不比对内容**）+ `idempotentHit=true`，零新增 |
| `batchId`（列上） | `idx_ledger_user_batch` **普通索引** | — | **不拦任何写入**，只用于 `findByBatchId` 回读加速 |

🔴 三个名字只差一两个词（`uniq_ledger_user_client` / `uniq_ledger_user_batch` / `idx_ledger_user_batch`）。混淆的直接后果是「按单笔不唯一」写出双记逻辑，或「按行唯一」让批量整批回滚。

### 4.5 幂等回读与结果还原（实现要点，防「修复假生效」）

| 步骤 | 规则 |
|---|---|
| ① 同批 `clientId` 重复检查 | **早于** `batchId` 幂等预检 —— 请求自相矛盾，不属「重放」 |
| ② `batchId` 幂等预检 | `findByBatchId(userId, batchId)` 命中即返首批；**跳过范围只有逐笔内容校验**（信封校验与重复 `clientId` 照旧拒收） |
| ③ 逐笔字段校验 | 在 service 内做（DTO 刻意不 `@ValidateNested`），按笔收集 0-based `failedIndexes` |
| ④ 事务整批性 | `startTransaction` → 逐笔 insert → 全成功 commit；任一失败 rollback。**绝不半成功** |
| ⑤ 并发兜底 | 撞 `1062`/`1213` → 回读（先 `batchId` 后 `clientIds`）：判全 → 幂等成功；判不全 → `4090`；`1213` 先换连接重试 1 次 |
| ⑥ 还原顺序 | `ids`/`clientIds` 按**请求顺序**还原（`preferredOrder`）；回读未覆盖全部请求 `clientId` ⇒ 视为部分命中 → 冲突 |
| ⑦ 回显 batchId | `hitBy='client'` 时回**既有行**的真实 `batch_id`（存量单笔行为 `NULL` ⇒ 回 `null`），**不回**请求值 |

> ③④⑤⑥ 必须共用**同一份**还原实现（`toIdempotentResult`）：历史缺陷的根因就是「还原逻辑只写在预检里、catch 里没有」。

---

## 5. 接口全景与码表（交叉引用，不复制）

**唯一出处：`api-design.md`。** 本节只给全景与三处最容易搞错的结论，细节一律看上表文件。

| 方法 | 端侧路径 | 一句话 | 成功 | 特有失败 |
|---|---|---|---|---|
| GET | `/api/ai/ledger/normalize` | 显式 405 占位 | — | `405` / `4050` |
| POST | `/api/ai/ledger/normalize` | agent final JSON → draft（**纯计算不落库**） | `200` / `0` | `400` / `4000` + `data.reason`（4 值） |
| POST | `/api/ai/ledger/entries` | 写一笔（`clientId` 幂等） | `200` / `0` | `400` / `4000`（含 `amount_out_of_range` / `field_too_long`） |
| POST | `/api/ai/ledger/entries/batch` | 1..5 笔、批次幂等、整批回滚 | `200` / `0` | `400` / `4000` + `failedIndexes`；`409` / `4090` |
| GET | `/api/ai/ledger/entries` | 列表（归属取 token、`deleted_at IS NULL`、**不出 `raw_text`**） | `200` / `0` | `400` / `4000` |
| GET | `/api/ai/ledger/summary` | 汇总（`category` \| `period`，只返有数据的桶） | `200` / `0` | `400` / `4000` |

**三处最容易搞错的结论（详见 `api-design.md` §3）**

1. **判据只看 body 的 `code`**，不要用 http_code 单独下结论。
2. **HTTP 分层**：ledger 6 条路由挂类级 `LedgerHttpStatusFilter` ⇒ 400/401/405/409/500 是**真状态码**；ai-service **其它**路由仍走全局 `UnifiedExceptionFilter`（`:57` 恒 `status(OK)`）⇒ **200 + code**。
3. **`4040` 恒 200 是现状不是 bug**：它是「已转发到下游，但该服务没有这条路由」（dev/prod 未部署 ledger）的唯一信号，**不构成任何通过证据**。

---

## 6. 分期与状态

### 6.1 实际三批（按工程顺序，不是按功能面）

| 批 | 代号 | 内容（实际落地的） | 产物 |
|---|---|---|---|
| 1 | **M0** | `0032` 建表（21 列）· `ledger-normalize.ts` 纯函数（金额/日期阶梯/类目/意图）· agent 定义 `seed()`（`keywords` 恰 5 · `streaming=false`）· `POST /normalize` 接口 | S1–S4 四份契约 |
| 2 | **L2** | `POST /entries/batch`（1..5 笔事务 + 批次幂等）· 内置分类字典 · `0033` 加 `batch_id` + 行上 UNIQUE | L2 批量接口实施凭证 |
| 3 | **P1** | `0034` 批次级唯一（建 `ledger_batches` + 行上唯一**降级**）· D2/D3/D4/D5/D9/D10 修复（列序确定化、时区纯数值换算、并发 409、错误脱敏等） | P1 修复实施规格 + 批次级唯一施工说明 |

> 三批的共同特征：**先有判据后有码**，且每批都带「修复上一批埋的坑」——M0 埋 `direction` 隐式默认，L2 埋行上唯一，P1 收两个。这正是本 design 把 K-13 与 §4.3 写死的原因。

### 6.2 与 PRD `K1–K7` 的差异（照 PRD 读会读错）

| PRD 拆卡 | PRD 原计划 | 实际 | 差异性质 |
|---|---|---|---|
| K1 | `cn-number.ts` + 单测（金额矩阵） | **无此文件**；金额解析在服务端 `ledger-normalize.ts` + `checkAmountCents` | 🔀 **换了落点**（前端纯函数 → 服务端纯函数） |
| K2 | `ledger-parse.ts` + 单测（分类词典/时间词/多笔切分） | **无此文件**；同上，全在服务端 | 🔀 换了落点 |
| K3 | `services/asr.ts`（录音+上传+health 预检+失败映射+401 续传） | `services/asr.ts` 存在（录音/上传/health/失败映射有）；**401 续传未实现** | ⚠️ **部分未落地**（见 G-2） |
| K4 | 后端 `ledger` 模块（表/迁移/**CRUD**/summary/网关前缀） | 表/迁移/summary/网关前缀有；**CRUD 只有 C + R**（无 U/D） | ⚠️ **「UD」未实现**（T7 决策） |
| K5 | 账本页 + 确认卡（含手输、空态、本月/上月切换、high 折叠） | 有（`packageLedger/pages/ledger/{index,list,statistics}` + 14 屏原型） | ✅ 对齐（形态更细，拆出 4b/4c/5） |
| **K6** | **编辑 / 左滑删除 + 失败态（V12 的载体），S** | **未实现**：无 `PATCH`/`PUT`/`DELETE`，端侧无改删入口；原型 S10 屏存在但**不可达** | 🔴 **未实现**（本表最重要一行） |
| K7 | `app.json` 权限 + `features.ts` + 隐私指引 + **真机验收 V1–V15** | `app.json` 分包已注册、隐私屏有；**真机验收未做**（只到 local 运行态/单测） | ⚠️ 部分 |

**结构差异一句话**：PRD 的 K1–K7 是**按功能面**拆的前端为主计划（纯函数 → 页面 → 改删 → 验收）；实际落地是**按工程风险**拆的三批（建表 → 批量幂等 → 唯一性纠偏）。**两者不是同一套编号，不能互相当进度表**。唯一需要显式钉死的是：

> 🔴 **T7 已决：不补 PATCH/PUT/DELETE。PRD K6（改/删）未实现，本方案不补。** 落库后**无 in-app 纠错路径**是产品事实，不是遗漏。

### 6.3 环境状态矩阵（防「已实现」误读）

| 环境 | ledger 路由 | 状态字段该写什么 | 证据 |
|---|---|---|---|
| **local** | 已进运行态（6 条路由可达） | — | 本地实测 |
| **dev** | **无**（转发后 `code 4040` + HTTP 200） | — | `124` §3.8 |
| **prod** | **无**（同上） | — | 同上 |
| 本 spec | — | **`实施中`** | dev/prod 均无路由 ⇒ 不得写「已实现」 |

> 🔴 在 dev/prod 路由上线之前，**任何判据都不得标 `D` 层（dev/prod）通过**。`4040` 不算证据。

---

## 7. 技术决策（承接 `requirements.md` 的 D 表，续编不重号）

> `requirements.md` §2 的 D 表用 **K-01…K-18** 编号。本节**接着编 K-19 起**，不重复、不重写那 18 条；每行只给「结论 / 理由 / 真源」，正文不复制。

| 编号 | 结论 | 理由（一句话） | 真源 |
|---|---|---|---|
| K-19 | **14 屏状态机收敛到本文件 §3 一处**；屏 id 以原型 HTML 实际 `id="screen-*"` 为准（`ledger`/`record`/…/`edit`/`expired`） | 此前只活在原型决策记录与 1780 行 HTML 里，方案层无单一状态机；决策记录 v2 的 key 列表与 HTML 有 2 处不一致 | 本节 §3；原型 `:449-1075`、注册表 `:1159-1172` |
| K-20 | **语音解析全部在服务端**（`ledger-normalize.ts`），端侧只做「收音 + DTO 组装 + 展示」，**不建** `cn-number.ts` / `ledger-parse.ts` | 同一套金额/日期口径若两端各写一份必然漂移；且服务端才是契约层（DTO `@MaxLength` 兜底） | `services/ledger.ts` 导出清单（无解析函数）vs `ledger-normalize.ts` |
| K-21 | **索引最终形态以 0034 为准；`0033` 已作废、不许重复执行** | 0033 按**索引名**判存，0034 已把该名索引 DROP 改名 ⇒ 重跑会重建 UNIQUE ⇒ 批量 2 笔以上整批 1062 | §4.3；`0033`/`0034` 两支判存 SQL |
| K-22 | **唯一性分层**：行级 `uniq_ledger_user_client` **UNIQUE（未降级）**；批次级 `ledger_batches` PK；`ledger_entries.batch_id` 上**只有普通索引** | 一批 = N 行明细，行上唯一会让第 2 行必 1062；单笔幂等仍必须靠行级唯一 | §4.3 / §4.4；`ledger-entry.entity.ts` 的 `@Index` 注释 |
| K-23 | **`ledger_batches` 只写不读**，不是第二事实源 | 幂等重放走 `findByBatchId`（查 `ledger_entries`）；把批次表当读源会与行数据产生两份真相 | `ledger-batch.entity.ts` 类注释；`ledger.service.ts` `findByBatchId` |
| K-24 | **幂等回读顺序 `batchId` → `clientIds`**，`hitBy` 表达来源；`hitBy='client'` 时**不回**请求的 `batchId` | 存量单笔行 `batch_id` 为 `NULL`，回请求值等于宣称一个从未落库的批次 | §4.5；`toIdempotentResult` |
| K-25 | **列表出参白名单 18 列**，禁 `raw_text` / `deleted_at` / `batch_id` | 原文泄露是隐私承诺问题；`batch_id` 是内部幂等键 | §4.1；`LEDGER_LIST_EXCLUDED_COLUMNS` + `list()` 显式 select |
| K-26 | **`summary.totalCents` 由 `buckets` 求和得出**（不二次查 SQL）；`period` 桶用**纯数值换算**，禁 `FROM_UNIXTIME` | 天然保证「各桶之和 === 总计」；`FROM_UNIXTIME` 按会话时区渲染会二次叠加 +08:00，使 19:00/23:30 落次日 | `ledger.service.ts` `summary()` |
| K-27 | **批量事务整批性**：全或无，绝不半成功 | 3/5 落库会让用户误以为全记上，属静默错账 | §4.5 ④ |
| K-28 | **错误脱敏**：DB 原文（列名/索引名/表名/`clientId`/`Deadlock found…`）只进服务端日志，响应固定文案 | 透出即泄露结构且不可读；`1406`/`1264` 原文都含列名 | `ledger-errors.ts` 三个固定文案常量 |
| K-29 | **S10「改/删」屏无后端可达路径**，属原型展示屏，不可据此认为改删可用 | 与 NG-1 / T7 一致；补齐会撞三件未设计的事 | §3.4 |

---

## 8. 判据 → 验证手段对照（与 `requirements.md` §3.5 的层级一一对应）

| 层级 | 手段 | 本 feature 的落点 | 能证明什么 / 不能证明什么 |
|---|---|---|---|
| **U** 单测 | `servers/ai-service/src/ledger/*.spec.ts`（10 份） | `ledger-normalize.spec.ts`（金额/日期阶梯）、`ledger-entries.dto.spec.ts`、`ledger-batch.{dto,service,concurrency,controller}.spec.ts`、`ledger-reject.spec.ts`、`ledger-summary.period.spec.ts` | 能证纯函数与 DTO 契约；**不能**证真机交互 |
| **L** local 运行态 | local 服务已起、6 条路由可达 | 端侧联调 + `curl` 断言 `code` | 能证接口形状与码表；**不能**证 dev/prod |
| **M** 真机 | 真机目视 | 权限弹窗、录音手势、3 秒出卡 | 模拟器测不出 |
| **D** dev/prod | — | **全部未覆盖**（无路由，`4040`） | `4040` **不构成通过** |

**验证判据表（V1…V9，本方案自身的可执行锚点）**

| 编号 | 判据（可测） | 判定方式 |
|---|---|---|
| V1 | 6 条路由全部可达，且 `GET /normalize` 返 `405` + `code 4050` | local `curl -X GET …/normalize` |
| V2 | ledger 6 条路由的 DTO 校验失败是**真 400**（不是 200） | `curl -X POST …/entries -d '{}'` → 断言 http_code=400 且 `code=4000` |
| V3 | 非 ledger 路由（如 `asr/health`）异常仍是 **200 + code** | 对照断言，证明分层未被「统一修」 |
| V4 | dev/prod 打 ledger 路由 → **HTTP 200 + `code 4040`**，且该结果**不进入**任何通过清单 | 一手对照 `124` §3.8 |
| V5 | 同 `batchId` 重放（内容与笔数都改）→ `idempotentHit=true`、`ids`/`batchId` 为首次、库内 `COUNT(*)` 不变 | local 两连发 + 查库计数 |
| V6 | 一次提交 2~5 笔**全部成功**（不因 1062 整批回滚） | local 提交 5 笔 + 查库 `COUNT(*)=5` |
| V7 | `INDEX` 自检 SQL：`(user_id,batch_id)` 上恰 **1 条**索引且 `NON_UNIQUE=1`；`uniq_ledger_user_client` 仍 `NON_UNIQUE=0` | §4.3 自检 SQL |
| V8 | `GET /entries` 出参**不含** `raw_text` / `deleted_at` / `batch_id` | 断言 `items[0]` 的 key 集合 |
| V9 | `summary` 各桶 `amountCents` 之和 === `totalCents`（整型分） | local 造 20 笔 + 断言 |

> 以上 V1–V9 全部可在 **local + 单测** 内判定；**没有一条**依赖 dev/prod。

---

## 9. 风险与已知缺口（照实列，不粉饰）

| # | 缺口 / 风险 | 现状 | 处置 |
|---|---|---|---|
| **G-1** | **PRD V12 / K6「改删」未实现** | 无 `PATCH`/`PUT`/`DELETE`；原型 S10 屏不可达 | 记 NG-1 + R20「未落地」；**不写成通过**；若要真做先立新 feature |
| **G-2** | **R05「401 自动续传一次」与现状不一致** | 端侧无续传实现（`services/ledger.ts` 只依赖 `utils/request` 全局兜底）；原型 S12 文案为「重新登录后**重说一次**」；PRD K3 计划里有「401 续传」 | `requirements.md` 已把 R05 标「部分」，但**判据仍写着「自动续传该次上传一次」** ⇒ 实际是「未落地」。建议下一轮把 R05 改「未落地」并在 §5 立修复卡（本轮不改他人文件） |
| **G-3** | **R02「备注 30 码点处停止接受输入」端侧未实现** | `services/ledger.ts:271` 是**提交组装时**的 `.slice(0, 30)`（兜底），不是输入框限制；`packageLedger/pages/ledger/index/index.wxml:15` 的 `maxlength="200"` 是**语音文本输入框**，不是备注框 | R02 该条判据实际未达成；端侧应加「字数 x/30 + 到 30 停止输入」（`requirements.md` Q2 已提，属代码改动另开卡） |
| **G-4** | **原型 S10 改删屏存在但与 NG-1 冲突** | 屏在主链路之外、无接口 | 本文件 §3.4 显式标「不可达」；是否下线该屏由 `ux-prototype-designer` 决定 |
| **G-5** | **`设计决策记录-v2.md:34` 的 14 屏 key 与 HTML 实际 id 不一致** | 记录写 `discover`/`card`，HTML 是 `ledger`/`record`；记录漏 `edit` | 本文件以 HTML 为准；建议下一轮修订该记录（本轮不改） |
| **G-6** | **审核类目风险**（小程序主体是英语学习，新增记账有「功能与类目不符」驳回风险） | 未解 | 属「该不该做」，归主理人/用户；`requirements.md` NG-2 已记「不做上架动作」 |
| G-7 | `date_precision` 不建列，但原型 S4c 需要它判「日期未识别」 | 该值只在 draft 层出参（`dateResolved`/精度），不落库 | 已由 K-13 决定；落地侧不得为了判屏而在 DB 加列 |

---

## 10. 待确认（每条带默认建议，不阻塞本 spec 落盘）

| 编号 | 事项 | 默认建议 |
|---|---|---|
| Q-1 | 单笔 `POST /entries` 的 `id` 在 JSON 里是 `number` 还是 `string`？（service 声明 `number`，`BatchCreateResult.ids` 声明 `string[]`，端侧 `bigintStringToNumber` 两者都接） | **统一成 `string`**（bigint 精度安全，与批量一致）；需一次实测取一手证据后再改声明 |
| Q-2 | 原型 S10「改/删」屏保留还是下线 | **保留但从演示主链路摘除**（本文件已标不可达）；下线需同步改原型与凭证 |
| Q-3 | `requirements.md` R05 / R02 两条判据是否改口径（见 G-2 / G-3） | 改 R05 → 「未落地」；R02 补一条「端侧输入限制」为独立修复卡。**本轮不改 `requirements.md`** |
| Q-4 | `0033` 在「重置本地库」脚本里如何体现「只跑一次」 | 脚本显式顺序 `0032 → 0033 → 0034`，并在 0033 前加注释「不得重复执行」；不用 `apply-migrations.sh`（K-17） |
| Q-5 | dev/prod 何时上 ledger 路由 | 归发布角色；未上之前 feature 状态保持 `实施中` |

---

## 11. 历史契约指针（**只给路径 + 一句话，不复制正文**）

> 依据 `345` 的 PD-8：**留原处 + 加指针**。不删（它们是结论的一手取证），不搬（避免第二份真源）。

| 主题 | 路径 | 一句话 |
|---|---|---|
| M0-S1 建表契约 | `docs/development/reports/2026-12-07-记账M0-S1-ledger_entries建表契约.md` | 0032 的列契约、五处修订（含 `raw_text` 60→255）、迁移执行方式 |
| M0-S2 归一化契约 | `docs/development/reports/2026-12-07-记账M0-S2-ledger-normalize契约.md` | 金额判定顺序、日期阶梯顺序、`pin`/`raw` 分离、不造未来时间 |
| M0-S3 agent 定义契约 | `docs/development/reports/2026-12-07-记账M0-S3-ledger-agent定义契约.md` | `keywords` 恰 5 个、`streaming=false`、走 `seed()` 不手写 SQL |
| M0-S4 接口契约 | `docs/development/reports/2026-12-07-记账M0-S4-normalize接口契约.md` | `/normalize` 路由、请求 DTO、`clientTs` 区间、码→HTTP |
| L2 批量接口凭证 | `docs/development/reports/2026-12-09-L2批量接口与内置字典实施凭证.md` | `entries/batch` 与内置分类字典的落地记录 |
| P1 修复实施规格 | `docs/development/reports/2026-12-09-P1修复实施规格-D2D3D4D5D9D10-rd-engineer.md` | 金额越界/字段超长/并发 409/时区换算等 D 项修复 |
| P1 批次级唯一施工说明 | `docs/development/reports/2026-12-09-P1批次级唯一-施工设计说明.md` | 0034 的「建表 + 索引降级」两支为何缺一不可 |
| 原型（定版） | `docs/ui/prototypes/ledger-minigram-原型稿-2026-12-09-v2.html` | 14 屏 / `Proto: cad0a530…` + `Design: pass` |
| 原型决策记录 v2 | `docs/ui/prototypes/ledger-minigram-设计决策记录-v2.md` | 定版基线、T1–T8（含 T7 不补 PATCH/DELETE）、P2 修复 |
| 缺口盘点与补齐路径 | `30-任务产物/2026-12-07-记账产品本地部署/345-记账SDD缺口盘点与补齐路径-rd-product.md` | 四件产物全缺的性质判定、14 条口径、分批估档 |

---

## 变更日志

| 日期 | 变更 | 来源 |
|---|---|---|
| 2026-12-09 | 新建本文（批 2）。补 345 指出的四项缺口：① 14 屏状态机收敛到 §3 一处（并标 S10 不可达）② §4 全局数据模型给出 0032→0033→0034 **最终形态** + 显式「0033 已作废、不许重复执行」③ §5 接口全景交叉引用 `api-design.md` ④ §6 按实际 M0/L2/P1 三批写、标出与 PRD K1–K7 的差异并显式写「**K6 改删未实现**」；新增技术决策 K-19…K-29（承接 requirements 的 K-01…K-18，不重号）；状态填 `实施中`（dev/prod 无 ledger 路由，`4040`） | `requirements.md` + 345 + 3 个迁移 + controller/DTO/entity/service/normalize + 原型 HTML v2 + 两份过滤器 |
