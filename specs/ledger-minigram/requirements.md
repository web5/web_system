# 记账小程序 · 需求 spec

> 状态：实施中 ｜ 2026-12-09

> 开关：CHANGELOG=off · HISTORY_NOTE=off · FAQ_KEEP=on
> 范围：`apps/kedou-ai-minigram`（前端）+ `servers/ai-service`（后端）+ `migrations/`
> 上游：本文件只定义「做成什么」；「怎么做」见 `specs/ledger-minigram/design.md`（批 2 待补）
> 性质：**规格追认**，不是新设计——三端代码、3 个迁移、14 屏原型、18 条口径都先落地了，本文件是它们的**唯一可索引出口**
> 效力范围：所有「已落地」结论只到**本地运行态 / 单测**；dev/prod **无** ledger 路由，本文件不声明上线、发布、验收通过

---

## 0. 现状事实（代码为真相源）

> **判定口径**：本文件凡写「已落地」，意思都是「代码在 `master` 工作区存在且可读」；凡写「已验证」，层级按 §3.5 标注。
> 与任何文档冲突时**以代码与迁移 SQL 为准**（`synchronize:false` 下 DDL 只有迁移文件作数）。

### 0.1 后端（`servers/ai-service/src/ledger/`）

| 事实 | 位置 / 证据 |
|---|---|
| 路由前缀 `@Controller('ai/ledger')` ⇒ 端侧 `/api/ai/ledger/*`；网关 `/api/ai/*` 整体转发，网关**零改动** | `ledger.controller.ts:119`；契约 `2026-12-07-记账M0-S4-normalize接口契约.md` §2 |
| 实际路由**6 条**：`GET normalize`（显式 405 占位）、`POST normalize`、`POST entries`、`POST entries/batch`、`GET entries`、`GET summary` | `ledger.controller.ts:133/139/175/221/275/288` |
| 🔴 **无** PATCH / PUT / DELETE（故意设计，T7 决定不补）⇒ 落库后**无 in-app 纠错路径** | 同上文件全文；`docs/ui/prototypes/ledger-minigram-设计决策记录-v2.md` 定版基线 T7 |
| 类级挂了 `LedgerHttpStatusFilter` ⇒ 本模块 DTO 校验失败 / 缺 token / 405 是**真 HTTP 状态码**（400/401/405），不是「200 + code」 | `ledger.controller.ts:121`；S4 契约 §5 |
| local 已进运行态；**dev / prod 未上**（转发到下游后路由表缺失，返回 `code 4040` 且 HTTP 200） | `124-线上端侧量级证据可取性勘察-rd-releaser.md` §3.8（该文件结论，本文件未重新取数） |
| 四字符串字段上限唯一真源 = `LEDGER_FIELD_MAX { note 30, rawText 255, modelId 64, agentDefId 32 }`；列宽另存 `LEDGER_COLUMN_LENGTH`（`note` 列宽 60 只是余量） | `ledger-field-limits.ts` |
| `@MaxLength` 按 **Unicode 码点**计数（不是 UTF-16 单元），已实测 | `342-339修后重证-rd-tester.md` K-1（并更正 `339` 遗留 1 与 `337` A4 的旧表述） |
| 归一化纯函数在 `ledger-normalize.ts`，拒收码 4 个：`amount_missing` / `direction_missing` / `agent_json_invalid` / `entries_empty`，全部 400 | `ledger-errors.ts`；S4 契约 §5 |
| 类目白名单 **10 个**：`food/transport/shopping/home/fun/medical/edu/social/other/salary`；`salary` 仅 `direction=income` | `ledger-normalize.ts:22`；`77` §3.2 |
| `intent` 白名单 **5 个**：`record/multi/query/clarify/not_ledger`；白名单外按 `clarify` + `intent_invalid` | `ledger-normalize.ts:71` |

### 0.2 数据库（`migrations/`）

| 事实 | 位置 / 证据 |
|---|---|
| `ledger_entries` 建表于 `0032_ledger_entries.sql`；`amount_cents INT UNSIGNED`（整数分）、`occurred_at_ms BIGINT`（UTC epoch ms）、**无** `date_precision` 列 | `0032_ledger_entries.sql`；建表契约 `2026-12-07-记账M0-S1-ledger_entries建表契约.md` §2.1 |
| `direction` = `ENUM('expense','income') NULL` + 表级 `CHECK (direction IS NOT NULL)`，**不写 DEFAULT** | 同上 §2.1 第 3 条 |
| `0033` 给 `ledger_entries` 加 `batch_id VARCHAR(36) NULL` + `UNIQUE KEY uniq_ledger_user_batch (user_id, batch_id)` | `0033_ledger_entries_batch_id.sql` |
| `0034` 建 `ledger_batches`，**PRIMARY KEY `(user_id, batch_id)`** —— 批次级唯一性的唯一 DB 载体 | `0034_ledger_batches_and_index_downgrade.sql` |
| `0034` 同批把 `ledger_entries` 的 **`uniq_ledger_user_batch`**（UNIQUE）→ `idx_ledger_user_batch`（普通索引）。**降级的是"批次"那条，不是"单笔"那条** | 同上文件 ① ②-a ②-b 两支都必须执行 |
| 单笔幂等键 `uniq_ledger_user_client (user_id, client_id)` **仍是 UNIQUE**，未降级 | `0032_ledger_entries.sql:63` |
| 软删 `deleted_at DATETIME(6) NULL`，查询强制 `IS NULL` | 同上 |

> ⚠️ **易错点（写死在这里，防后来人抄错）**：0034 降级的是 `uniq_ledger_user_batch`；`uniq_ledger_user_client` 仍唯一。二者名字只差一个词，混淆会直接导致「按单笔不唯一」写出双记逻辑。

### 0.3 端侧（`apps/kedou-ai-minigram`）

| 事实 | 位置 / 证据 |
|---|---|
| 分包 `packageLedger/`：`ledger/index`（账本页）、`ledger/list`、`ledger/statistics`，已注册进 `app.json` | `apps/kedou-ai-minigram/app.json`、`packageLedger/pages/` |
| 端侧封装 `services/ledger.ts`；`note` 在**提交组装时**做 `.slice(0, 30)` 兜底截断（**UTF-16** 截断，会切半 emoji）；**输入框本身无截断、无字数限制**（RA-3 订正：原表述「输入框静默截断」语义偏差，行号对、语义不对） | `services/ledger.ts:271`（`buildCreateEntryDto` 内 `note: (draft.note \|\| '').slice(0, 30)`） |
| 服务端对同一上限做**兜底**（DTO `@MaxLength` 按码点）⇒ 端侧截断是体验层的，服务端才是契约层 | `ledger-field-limits.ts` + `create-ledger-entry.dto.ts` |
| 原型已定版：14 屏 / `Proto: cad0a530…` + `Design: pass` | `docs/ui/prototypes/ledger-minigram-原型稿-2026-12-09-v2.html`；决策记录-v2 |

### 0.4 与 PRD（`00-设计方案.md`）的 3 处漂移 —— 本文件已按现状处置

| # | PRD 原写法 | 现状 | 本文件处置 |
|---|---|---|---|
| DR-1 | §5 **V12「记错了能改能删」进 P0** | 后端**无** PATCH/DELETE（T7 不补）、端侧无改删入口 | **不写成通过**：R20 标「未落地」，进 §1.2 非目标 NG-1，另在 §5 记「若要立新 feature」 |
| DR-2 | §5 **V15「`raw_text` ≤60 字」** | 现行列宽与 DTO 上限均为 **255**；`S1` §2.1-1 明写 60 / 120 两个旧值**均已作废** | **以 255 为准**，V15 的 60 在 §6 变更日志记「作废」 |
| DR-3 | §5 的 V1/V6/V9a/V9b/V11/V14 等真机或取证类判据 | 只到本地运行态 / 单测；dev/prod 无 ledger 路由 | 判据保留，**逐条标验证层级**（§3.5），不让人以为「V1 已过」 |

---

## 1. 目标与非目标

### 1.1 目标

让用户「按一下、说一句就记上」：录音 → 语音识别 → 结构化解析（金额 / 收支 / 分类 / 时间）→ **可编辑确认卡** → 落库；配一本按月 → 按日分组的账本，含本月合计与分类占比。**永远不「说完直接落库」**——中间必过一张 3 秒可过的确认卡。

### 1.2 非目标（不做，编号化）

| 编号 | 非目标 | 理由（一句话） | 真源 |
|---|---|---|---|
| NG-1 | **不做 PATCH / PUT / DELETE**（已记账目不可改、不可删） | T7 已决；补改删会撞批次身份语义、summary 口径与软删/唯一索引关系（均未设计） | 决策记录-v2 定版基线 T7；`345` §2 K-14 |
| NG-2 | **不做任何上架 / 提审相关动作** | 审核类目风险未解（当前小程序主体能力是英语学习，凭空长出记账有「功能与类目不符」驳回风险），属「该不该做」范畴 | PRD `00-设计方案.md` §0「最大风险」；`345` §5 末条 |
| NG-3 | 不做多账户（微信/支付宝/现金/银行卡） | MVP 后置 | PRD §2.2 OUT |
| NG-4 | 不做预算与超支提醒 | 同上 | 同上 |
| NG-5 | 不做账本共享 / 多人协作 | 同上 | 同上 |
| NG-6 | 不做周期账单（房租/订阅） | 同上 | 同上 |
| NG-7 | 不做图表报表（P0 只给分类占比条） | 同上 | 同上 |
| NG-8 | 不做语音查询（「这个月花了多少」） | 同上 | 同上 |
| NG-9 | 不做导出 / 导入 / 对账 | 同上 | 同上 |
| NG-10 | 不做用户自建分类 | 同上 | 同上 |
| NG-11 | 不做跨月无限回溯（P0 只给最近 3 个月） | 同上 | 同上 |
| NG-12 | **不新建第 13 个服务** | 记账模块落 ai-service，架构方向是 12 → 4–6 进程 | PRD §4.4；实际落点已是 `ai-service` |

---

## 2. 已确认前提（D 表）

> 这些口径**已裁决冻结**，重写等于重新吵架。每行只给「一句话理由 + 真源指针」，**不复制原文**（真源在各任务产物 / 契约文件里，避免造第二份真源）。
> K-01…K-14 来自 `345` 盘点的 14 条冻结口径；K-15…K-18 是该文「顺带搬」的 4 条。

| 编号 | 口径（一句话） | 一句话理由 | 真源（路径 + 摘要） | 本文件落点 |
|---|---|---|---|---|
| K-01 | **批次幂等语义 A**：同 `userId+batchId` 重传**无论内容是否变化**，一律返回首次那批（`idempotentHit=true`、`ids` 为首次），不新增、不报错、**服务端不比对内容** | 若按「内容不同 → 409」，弱网重试时端侧会换 key 重提 ⇒ **双记** | `30-任务产物/2026-12-07-记账产品本地部署/327-batchId幂等语义裁决-rd-product.md`（语义 A 裁决段）；自洽性复核 `333-…复核-rd-product.md` | R10 |
| K-02 | **幂等载体是「批次」不是「行」**：`ledger_batches` PK `(user_id,batch_id)`；`ledger_entries.uniq_ledger_user_batch` 已降级为普通索引 | 只 CREATE 不 DROP 唯一索引 ⇒ 2 笔以上第 2 行必 1062 ⇒ 整批 ROLLBACK（修复假生效） | `migrations/0034_ledger_batches_and_index_downgrade.sql` 文件头 | R10、§0.2 |
| K-03 | **单笔幂等键** `uniq_ledger_user_client (user_id, client_id)`；`client_id` = 端侧 uuid v4 | 连点 / 重传只落一笔 | `docs/development/reports/2026-12-07-记账M0-S1-ledger_entries建表契约.md` §2.3 | R09 |
| K-04 | **`note` 业务上限 30 字**；列宽 60 是余量，**不可利用** | 按列宽补 60 ⇒ 服务端接受端侧禁止的值；更坏是 normalize 自造 60 又被自己 30 拒 | `337-note长度口径裁决-rd-product.md`（裁决段）；落地 `339-4字段长度上限-rd-engineer.md` | R18、R02 |
| K-05 | **四字段上限唯一真源**：`note 30 / rawText 255 / modelId 64 / agentDefId 32`，DTO 与列宽同源常量 | 各处裸数字会再次漂移（339 之前正是这样） | `servers/ai-service/src/ledger/ledger-field-limits.ts`；出处 `339-4字段长度上限-rd-engineer.md` | R18 |
| K-06 | **`@MaxLength` 按 Unicode 码点计数**（不是 UTF-16）；端侧 `.slice(0,30)` 才是 UTF-16 截断，会切半 emoji | 照旧表述去「修」服务端码点逻辑 = 修一个不存在的问题，真缺陷（端侧 slice）反被漏掉 | `342-339修后重证-rd-tester.md` K-1（更正 339 遗留 1 与 337 A4） | R18、R02 |
| K-07 | **判据只认 body `code`**；且 **http_code 有分层语义**：ledger 路由挂类级 `LedgerHttpStatusFilter` ⇒ DTO 校验失败/缺 token/405 是**真状态码**；ai-service **其它**路由仍是 `HTTP 200 + code` | ①在非 ledger 路由只看 HTTP 会把 `4040` 判成通过；②以为 ledger 也恒 200 会漏判真 400/401 | `124-线上端侧量级证据可取性勘察-rd-releaser.md` §1/§3.8；`ledger.controller.ts:119-121` | §3.5、R03、R11、R13 |
| K-08 | **`4040` 恒 200 是现状不是 bug**：`4040` = 转发到下游后路由表缺失（dev/prod 无 ledger 路由）；`404` = 网关没注册该段 | 把 `4040` 当缺陷去修会改网关兜底；按 `4040` 判「接口测过了」更危险 | `124-…勘查-rd-releaser.md` §3.8 | §0.1、§3.5 |
| K-09 | **`clientTs` 量级区间 `1e12 ~ 4.1e12`**（毫秒）；`@Min(0)/@Min(1)` 旧下界均已删；`1.5e12` 是合法整数 | 重写 `@Min(0)` ⇒ 10 位秒值静默落 1970 | `2026-12-07-记账M0-S4-normalize接口契约.md` §3-bis；`normalize-ledger.dto.ts` 常量 | R08 |
| K-10 | **日期阶梯顺序不可交换**：0 剥时段 → 0-bis 排除集 → 1 日号族 → 2 月级 → 3 日级 → 4 纯时段 → 5 落今天；**解析用 `pin`、回填用 `raw`** | 顺序反 ⇒ `上上周三` 被判 `day`，差一整周且完全静默 | `2026-12-07-记账M0-S2-ledger-normalize契约.md` §4 | R08 |
| K-11 | **不造未来时间**（C1 甲，用户拍板）：`occurredAtMs` **不晚于** `clientTs` 即可、不必等于；超了落当日 `00:00` + `future=true` | 下午 3 点记「明天午饭」落未来时间 ⇒ 列表按时间排序错乱 | 同 `S2` 契约 §5 | R08 |
| K-12 | **金额判定顺序**：先判 `null`（合法缺失，`intent=record` 整条拒收 4xx）再判范围；**`0` 是合法金额**；`>1e8` 降级 clarify | 顺序反 ⇒ `null` 当 0 ⇒ pendingDraft 落空，多轮补全白做 | 同 `S2` 契约 §2 | R07 |
| K-13 | **`direction` 不写 DEFAULT**：`ENUM('expense','income') NULL` + 表级 `CHECK (direction IS NOT NULL)`；**`date_precision` 不建列** | `ENUM NOT NULL` 无 DEFAULT 时 MySQL 隐式取首值 `expense` ⇒ 方向记反且无法归因；建 `date_precision` ⇒ 月级被当「本月同日」 | `2026-12-07-记账M0-S1-…建表契约.md` §2.1 第 3、4 条 | §0.2、R08 |
| K-14 | **没有 PATCH/PUT/DELETE**，落库后**无 in-app 纠错路径** | 「顺手补个删除」会撞批次语义、summary 口径、软删与唯一索引（未设计） | `docs/ui/prototypes/ledger-minigram-设计决策记录-v2.md` 定版基线 T7 | NG-1、R20 |
| K-15 | **`keywords` 恰 5 个**（`记账/记一笔/账单/开销/报销`）+ **`streaming=false`**；agent 定义走 `seed()` 不手写 SQL | 多一个关键词会在翻译/合同会话里抢路由；流式会把半截 JSON 推给端侧 → 空卡 | `2026-12-07-记账M0-S3-ledger-agent定义契约.md` §1/§2/§6 | R19 之外的 agent 面（本文件只记口径，不设判据） |
| K-16 | **`raw_text` 落库 255**（PRD V15 的 60 作废） | ASR 长句被截断 ⇒ 纠错调优样本失真 | `2026-12-07-记账M0-S1-…建表契约.md` §2.1 第 1 条（M12） | R18、§6 |
| K-17 | 迁移执行**不用** `apply-migrations.sh`（脚本有假读数） | 假读数会让「执行了」和「执行成功」脱钩 | `2026-12-07-记账M0-S1-…建表契约.md` §3 | 本文件不涉执行，仅记口径 |
| K-18 | **`client_ts` / `agent_confidence` / `model_id` / `fallback_used` / `agent_def_id` 五列**必须存在 | 缺 `client_ts` ⇒ 跨零点记账无法定基准；`agent_confidence` 用 DECIMAL 会被 mysql2 读成 string 导致比对静默错 | `2026-12-07-记账M0-S1-…建表契约.md` §2.1 第 2 条、§2.2 | §0.2 |

---

## 3. 需求清单与验收判据

### 3.1 需求全景

> 20 条需求 = **承接 PRD 的 16 条判据行**（V1–V15，含 V9a/V9b；V12 记未落地、V15 上限改 255）+ **新增 4 条契约面**（R08/R09/R10/R11，PRD 无 V 编号但已被冻结口径 K-09…K-12 / K-01…K-03 决定）。
> 「落地状态」只用三种值：**落地**（代码 + 契约在）／**部分**（有代码无判据载体）／**未落地**。**不写「已实现」**——dev/prod 无 ledger 路由（§0.1）。

| ID | 需求 | 对应 PRD | 优先级 | 落地状态 | 已知最高验证层级 |
|---|---|---|---|---|---|
| R01 | 语音记账主链路（录音→识别→确认卡→落库） | V1 | P0 | 落地 | L |
| R02 | 确认卡四字段可编辑（金额/类型/分类/时间/备注） | V3 | P0 | 部分（备注「30 码点停止输入」端侧未落地） | L（仅服务端码点计数 + 提交时截断这一半） |
| R03 | 解析失败不造假（不落 0 元、转手输、错误码不直出） | V4 | P0 | 落地 | L |
| R04 | 首用无断点（空态引导、授权、拒绝出口） | V13 | P0 | 落地 | L |
| R05 | 登录失效分流（401 重登后**重说一次**，**不自动续传**） | V14 | P1 | **未落地** | — |
| R06 | 弱网可用（飞行模式提示、重试重传、成功即清） | V11 | P1 | 部分 | — |
| R07 | 金额与文本解析矩阵（≥30 用例、`0` 与 `null` 严格区分） | V2 | P0 | 落地 | U |
| R08 | 时间解析阶梯 + 不造未来时间 + pin/raw 分离 | 新增（K-09/K-10/K-11/K-13） | P0 | 落地 | U |
| R09 | 单笔幂等（`clientId` = uuid v4，重传不双记） | 新增（K-03） | P0 | 落地 | L |
| R10 | 批次幂等语义 A（同 `batchId` 恒返首批、不比内容） | 新增（K-01/K-02） | P0 | 落地 | L |
| R11 | 批量事务边界（1..5 笔、整批回滚、4090 可重试） | 新增 | P0 | 落地 | L |
| R12 | 金额零误差（明细求和 === 汇总、分类桶之和 === 总计） | V7 | P0 | 落地 | L |
| R13 | 越权隔离（归属只取 token、无 token 401） | V8 | P0 | 落地 | L |
| R14 | ASR 未配置降级（麦克风禁用 + 手输可用 + 不弹技术错误） | V5 | P0 | 落地 | L |
| R15 | 录音权限拒绝（不崩溃、不重复弹窗、有设置引导） | V6 | P0 | 落地 | M |
| R16 | 端侧不留音频（三条路径零残留、重试缓存 ≤1） | V9a | P0 | 部分 | — |
| R17 | 服务端不落盘（0 处 `fs.write*`；10 次识别后无新增音频） | V9b | P0 | 落地（代码层）／取证未做 | — |
| R18 | 原文不泄露 + 字段上限（`rawText 255` / `note 30` / 码点计数 / 列表不出原文） | V15（修正）+ K-04/05/06 | P0 | 落地 | U |
| R19 | 零回归（首页/发现/NCE/收藏 + 用例清单可复核） | V10 | P0 | 部分 | — |
| R20 | 改 / 删已记账目 | V12 | **未落地** | **未落地** | — |

### 3.2 判据（EARS：WHEN/IF … THE SYSTEM SHALL …）

#### R01 语音记账主链路

- [ ] WHEN 用户在账本页按住悬浮麦克风并在 **≤60s** 内松手 THE SYSTEM SHALL 立即结束录音并发起一次识别，且按钮即刻进入「正在听…」可见态（不得出现无反馈等待）
- [ ] WHEN 识别成功且解析出金额与方向 THE SYSTEM SHALL 在松手后 **3 秒内**展示确认卡（判定对象是**卡面可见**，不是落库；真机口径，模拟器不计）
- [ ] WHEN 用户说「午饭三十五」 THE SYSTEM SHALL 在卡上呈现 金额 `35.00` / 类型 `支出` / 分类 `餐饮` / 日期 `今天` 四项
- [ ] WHEN 用户点「记上了」 THE SYSTEM SHALL 落库**一次**并返回账本页，在列表顶部插入该条目并高亮 **1.5s**
- [ ] WHEN 该笔落库完成 THE SYSTEM SHALL 使「本月合计」立即变化，且差值 === 该笔金额（分单位整数比对）
- 反例：说「午饭三十五」直接落库、不出现确认卡 → 不算做成（PRD 关键取舍 1：**绝不做说完直接落库**）
- 反例：松手后 3 秒既无卡也无超时提示（静默）→ 不算做成
- 反例：点「记上了」后列表不刷新、需手动下拉才看到 → 不算做成

#### R02 确认卡四字段可编辑

- [ ] WHEN 用户点卡上金额 THE SYSTEM SHALL 唤起数字键盘并**全选**当前值（直接输入即覆盖，不要求先删格）
- [ ] WHEN 用户把金额改成 `58.50` THE SYSTEM SHALL 以 `5850`（分）提交，不得出现浮点尾差
- [ ] WHEN 用户修改任一字段 THE SYSTEM SHALL 只改该笔卡面值，不动其它已解析字段
- [ ]（**部分落地** — RA-2 订正）WHEN 用户在备注框输入 THE SYSTEM SHALL 在 **30 个 Unicode 码点**处停止接受输入（一个 emoji 计 1，不得切半）
      - ✅ **服务端已落地**：`@MaxLength(LEDGER_FIELD_MAX.note)` = 30，按 Unicode 码点计数（`dto/create-ledger-entry.dto.ts:94`；`ledger-field-limits.ts`）
      - ❌ **端侧未落地**：无字数限制、无「到 30 停止输入」、无 `x/30` 计数。现状只有**提交组装时** `.slice(0, 30)` 兜底截断（`services/ledger.ts:271`）。`packageLedger/pages/ledger/index/index.wxml:15` 的 `maxlength="200"` 属**语音文本输入框**（`placeholder="例如：今天午饭 35 元"`），**不是备注框**
      - ⇒ 本条判据端侧不可勾选；端侧改动属独立修复卡（见 Q2 / Q6），本 spec 只改口径不改代码
- [ ] WHEN 用户点「记上了」 THE SYSTEM SHALL 以**卡面当前值**落库一次，列表与合计与卡面一致
- [ ] WHEN 类型被手动切到「收入」 THE SYSTEM SHALL 使分类可选 `salary`；切回「支出」时不得保留 `salary`
- 反例：备注能输到 60 字（按列宽）→ 不算做成（K-04）
- 反例：标称 30 字但按 UTF-16 截断，把 emoji 切成半个 → 不算做成（K-06）｜**现状即此缺陷**：端侧 `.slice(0,30)` 是 UTF-16 截断（`services/ledger.ts:271`），emoji 输到第 30 个附近会被切半；该条**未验**（需真机目视），不得勾选
- 反例：改了金额但落库用的是解析原值（卡面被忽略）→ 不算做成
- 反例：支出方向下仍能选 `salary` → 不算做成

> ⚠️ 与 R20 的边界：R02 只管**落库前**在卡上改；落库后改单笔属 V12，本 spec 不做（NG-1）。

#### R03 解析失败不造假

- [ ] WHEN 用户说「嗯那个」且解析不出金额 THE SYSTEM SHALL 不展示确认卡、不落库、不出现 `0` 元条目
- [ ] WHEN 解析不出金额 THE SYSTEM SHALL 直接进入手动录入表单，备注预填识别原文（≤30 码点，超出截断）
- [ ] WHEN 服务端返回 `code=4000` 且 `data.reason` ∈ {`amount_missing`,`direction_missing`,`agent_json_invalid`,`entries_empty`} THE SYSTEM SHALL 展示对应**人话文案**并给「重说」出口，**不得**把 `code` 或英文 `reason` 直出给用户
- [ ] IF `intent=record` 且金额为 `null` THEN THE SYSTEM SHALL 由服务端**整条拒收**（HTTP 400 + `code 4000`），不得降级为 0 元
- [ ] IF `intent∈{record,multi}` 且 `entries` 为空 THEN THE SYSTEM SHALL 拒收（`entries_empty`），不得返回成功并渲染 0 行空卡
- [ ] WHEN `intent=clarify` 且 `direction=null` THE SYSTEM SHALL 放行并保留已抽到的金额/分类/日期/备注（不得用「方向不知道」顶替「金额不知道」）
- 反例：说「嗯那个」出 `0.00` 卡 → 不算做成
- 反例：把「没听清」包装成「记账成功」→ 不算做成
- 反例：`code 4000` 直接把 `amount_missing` 弹给用户 → 不算做成
- 反例：空 `entries` 返回 200 + `warnings=[]` → 不算做成（盲测 RC-3 同类）

#### R04 首用无断点

- [ ] WHEN 新用户首次进入账本页且无任何账目 THE SYSTEM SHALL 展示空态引导（一句话说明 + 按住说话指引 + **常驻**手输入口），不得空白页
- [ ] WHEN 新用户首次录音 THE SYSTEM SHALL 触发微信录音授权弹窗；授权完成前不得写入任何账目
- [ ] IF 用户拒绝授权 THEN THE SYSTEM SHALL 不再重复弹窗，并给出「去设置」与「手输」两个出口
- [ ] WHEN 首用全流程走完（进入 → 录音 → 授权 → 拒绝 → 手输 → 落库）THE SYSTEM SHALL 每步都有可见反馈（无白屏、无「点了没反应」）
- [ ] WHEN 账本页处于任何状态（空态 / 有数据 / 语音不可用 / 网络断开）THE SYSTEM SHALL 手输入口**常驻可见**
- 反例：空态只有一行「暂无数据」无引导 → 不算做成
- 反例：拒绝授权后返回页面又弹一次 → 不算做成
- 反例：手输入口只在失败态出现 → 不算做成（PRD §2.2 明写常驻可见）

#### R05 登录失效分流 —— **未落地**

> 🔴 **订正（2026-12-09 · RA-1）：本条判据从「部分」降为「未落地」。**
> 原判据写「401 后自动续传一次」，但**端侧无续传实现**。一手证据：① `apps/kedou-ai-minigram/services/ledger.ts:4` 只声明「Bearer token 由 `request()` 注入、401 全局兜底」，本文件不自己处理 401；② 该文件 `grep -E "续传|retry"` **零命中**（唯一含 `401` 的是第 4 行那句注释）；③ 原型 S12 的文案与主按钮是「重新登录后**重说一次**」（`原型稿…v2.html:1071` 正文、`:1073` 主按钮「重新登录 · 重说」）。
> ⇒ **现状是「重新登录后重说一次」，不是「自动续传一次」**。验证层级**不得**标 `L` 或 `D`。

**设计意图（未达成 —— 只作历史口径留痕，不得当验收判据用）**

- ~~WHEN 录音完成后 token 已过期（HTTP 401 / `code 4010`）THE SYSTEM SHALL 触发一次重新登录，并自动续传该次上传一次~~
- ~~WHEN 续传成功 THE SYSTEM SHALL 继续走识别与确认卡，用户无需重按麦克风~~
- ~~IF 重新登录失败 THEN THE SYSTEM SHALL 保留本地临时录音供重试一次~~

**现状判据（可测，按现状验收 —— 不代表设计意图已达成）**

- [ ] WHEN 上传时 token 已过期（HTTP 401 / `code 4010`）THE SYSTEM SHALL 进入 S12「登录已过期」屏，明示「这句**没记上**」，并给「重新登录 · 重说」与「先手动记」两个出口，**不得**静默失败（屏与文案：`原型稿…v2.html:1066-1078`）
- [ ] WHEN 用户选「重新登录 · 重说」THE SYSTEM SHALL 回到 S2 重新录音，**不**重放上一段录音（现状即如此；`ledger.ts` 无续传路径）
- 反例：401 后静默失败、无任何提示 → 不算做成
- 反例：文案暗示「已自动重传 / 已替你续上」→ 不算做成（现状文案是「重说一次」，正确）
- 反例：把本条判据标成 `L`（local 运行态可证）或 `D` 通过 → 不算做成（端侧根本没有这条代码路径）

#### R06 弱网可用

- [ ] WHEN 设备处于飞行模式且用户点麦克风 THE SYSTEM SHALL 给出明确的「网络不可用」提示，并允许进入手输
- [ ] WHEN 网络恢复后用户点「重试」 THE SYSTEM SHALL 用本地临时录音重传（缓存**最多 1 条**），不要求重说
- [ ] WHEN 重传成功 THE SYSTEM SHALL 删除该条临时录音
- 反例：飞行模式点麦克风无任何反应 → 不算做成
- 反例：必须重说才能继续 → 不算做成
- 反例：重传成功后临时文件仍在 → 不算做成（与 R16 联动）

#### R07 金额与文本解析矩阵

- [ ] WHEN 输入「35块8」 THE SYSTEM SHALL 解析为 `3580` 分（¥35.8）
- [ ] WHEN 输入「一千二」 THE SYSTEM SHALL 解析为 `120000` 分（¥1200）
- [ ] WHEN 输入「35.5」/「35块5」/「三十五块五」 THE SYSTEM SHALL 三者得同一结果 `3550` 分
- [ ] WHEN 执行解析用例集 THE SYSTEM SHALL 全绿且用例数 **≥30**（正向 ≥10 + 反例 ≥10 + 边界），**机器判定**（jest）
- [ ] WHEN 金额为 `0` THE SYSTEM SHALL 视为**合法金额**（0 元挂号 / 免费领取），不得当缺失
- [ ] WHEN 金额缺失（`null`）THE SYSTEM SHALL 与 `0` 严格区分：`null` + `intent=record` → 拒收；`0` → 正常落库
- [ ] WHEN 金额 `>1e8`（分）或为负 THE SYSTEM SHALL 该笔降级 `clarify`（`amountCents=null` + `warning`），不整句丢弃
- [ ] WHEN 金额为非整数分 THE SYSTEM SHALL 拒收（不做静默截断）
- 反例：`35块8` 解析成 `380` 或 `358` → 不算做成
- 反例：`0` 被当 `null` 丢掉 → 不算做成
- 反例：`null` 被当 `0` 落库 → 不算做成（K-12 判定顺序反了）
- 反例：`35.555` 静默变 `3555` → 不算做成

#### R08 时间解析阶梯与不造未来时间

- [ ] WHEN 输入「上上周三」 THE SYSTEM SHALL 命中排除集、不给日级精度（`date_precision=none` + 置信度 <0.6），且**金额与分类照抽、整笔不丢**
- [ ] WHEN 输入「上个月五号」 THE SYSTEM SHALL 判 `day`（最长优先，不得只取「上个月」月级）
- [ ] WHEN 输入「昨天晚上」 THE SYSTEM SHALL 判 `day` 且取昨天（最长优先于裸「昨天」）
- [ ] WHEN 输入「N月」（无日号）THE SYSTEM SHALL 判 `month` 且 `occurredAtMs=null`
- [ ] WHEN 只有时段词（如「中午」）THE SYSTEM SHALL 落当日对应整点（中午 `12:00`），`date_raw=""`
- [ ] WHEN 钟点/时段整点晚于 `clientTs` THE SYSTEM SHALL 落该日 `00:00` + 时段 `none` + `future=true`（不得造未来时间）
- [ ] WHEN 产出确认卡时间文案 THE SYSTEM SHALL 显示用 `raw` 原文、判定用剥时段后的 `pin`（两值不混用）
- [ ] WHEN 收到 `clientTs` THE SYSTEM SHALL 只接受 **`1e12 ~ 4.1e12`** 的整数毫秒；区间外返回 HTTP 400 + `code 4000`（不得静默 ×1000 兼容）
- [ ] WHEN 构造 `occurredAtMs` THE SYSTEM SHALL 由最终时刻反推 `timePeriod`（不得两处并行赋值，避免「落 12:27 却标 evening」）
- 反例：「上上周三」被判 `day`（差一整周且完全静默）→ 不算做成
- 反例：下午 3 点说「明天午饭」落出晚于当前时刻的 `occurredAtMs` → 不算做成
- 反例：月级给了某天 `12:27` → 不算做成
- 反例：10 位秒值被当毫秒用、落 1970 且 `warnings` 与正常一致 → 不算做成

#### R09 单笔幂等

- [ ] WHEN 同一 `clientId`（uuid v4）因连点/重传再次提交 THE SYSTEM SHALL 只落一笔，第二次返回 `idempotentHit=true` 与首次 `id`
- [ ] WHEN `clientId` 非 uuid v4 THE SYSTEM SHALL 返回 HTTP 400 + `code 4000`，不写库
- [ ] WHEN 两笔 `clientId` 不同但内容完全相同 THE SYSTEM SHALL 落**两笔**（幂等键是 `clientId`，不是内容）
- 反例：连点两下记两笔 → 不算做成
- 反例：同 `clientId` 重传返回新 `id` → 不算做成
- 反例：按内容去重，把用户真实的两笔同类消费合成一笔 → 不算做成

#### R10 批次幂等语义 A

- [ ] WHEN 端侧提交一个已提交过的 `batchId`（同 `userId+batchId`）THE SYSTEM SHALL 恒返回首次那批（`idempotentHit=true`，`ids`/`batchId` 均为首次），**零新增行**
- [ ] WHEN 重传时 `entries` 内容与笔数都与首次不同 THE SYSTEM SHALL 仍返回首次那批，不报错、**不比对内容**、不新增
- [ ] WHEN 已提交 `batchId` 重放时带了非法字段 THE SYSTEM SHALL 仍按幂等返回首批（信封校验除外：0 笔 / >5 笔 / `batchId` 非 uuid4 仍拒收）
- [ ] WHEN 新 `batchId` 且某笔字段非法 THE SYSTEM SHALL 拒收整批（HTTP 400 + `data.failedIndexes`）
- [ ] WHEN 同一批内出现重复 `clientId` THE SYSTEM SHALL **早于** batchId 幂等预检判为整批拒收（HTTP 400），且文案与「字段不合法」可区分
- [ ] WHEN 一次批量落库 2~5 笔 THE SYSTEM SHALL 全部成功（不得因行级唯一索引撞 1062 而整批回滚）
- [ ] WHEN 幂等命中 THE SYSTEM SHALL 回显条数 = **回读行数（首批 N1）**，不按本次请求笔数回显
- 反例：内容不同就返回 409 → 不算做成（会诱导端侧换 key 重提 ⇒ 双记）
- 反例：同 `batchId` 重传新增行 → 不算做成
- 反例：回显条数按本次 `dto.entries.length` → 不算做成
- 反例：2 笔批次第 2 行 1062 整批 rollback → 不算做成（K-02 的「修复假生效」）

#### R11 批量事务边界

- [ ] WHEN 一次提交 **>5 笔** THE SYSTEM SHALL 拒收（整批不记），不截断、不部分落库

> 🔴 **两层闸说明（RA-5 补，防被读成「服务端会截断」）**：
> ① **端侧前置拦截** —— `buildBatchDto()` 在 `drafts.length > 5` 时直接 `throw`（`services/ledger.ts:283-285`，`BATCH_MAX = 5`，注释「1..5 笔前端前置拦截」），**请求根本不发出**，且**不是**「截断成 5 笔再提交」；
> ② **服务端二道闸** —— `@ArrayMaxSize(LEDGER_BATCH_MAX_ENTRIES)` = 5（`dto/batch-create-ledger-entries.dto.ts:31`，message「entries 最多 5 笔，请分两次提交」）⇒ HTTP 400 + `code 4000`。
> ⇒ **服务端不截断、也不存前 5 笔**，>5 一律整批拒收。端侧若绕过前置拦截直接发 6 笔，服务端必 400。
- [ ] WHEN 一次提交 **0 笔** THE SYSTEM SHALL 拒收（`entries_empty` 语义），不得返回成功
- [ ] WHEN 批量中任一笔非法 THE SYSTEM SHALL 整批不记，并以 **0-based** `failedIndexes` 指明位置
- [ ] WHEN 两请求并发写同一批次且回读无法判定归属 THE SYSTEM SHALL 返回 HTTP 409 + `code 4090`（可重试），且**不写半批**
- [ ] WHEN 返回 409/400 的错误文案 THE SYSTEM SHALL 不含表名/索引名/`clientId`/DB 原文
- 反例：第 3 笔非法但前 2 笔已落库 → 不算做成
- 反例：>5 笔静默截成 5 笔 → 不算做成
- 反例：4090 时库里已有部分行 → 不算做成
- 反例：把 `Data too long for column 'note'` 透给端侧 → 不算做成

#### R12 金额零误差

- [ ] WHEN 任取 **20 笔**明细求和并与 `GET /api/ai/ledger/summary` 的 `totalCents` 比对 THE SYSTEM SHALL 完全相等（整型分比较，禁止浮点）
- [ ] WHEN 汇总按 `category` 分组 THE SYSTEM SHALL 各桶 `totalCents` 之和 === 总 `totalCents`
- [ ] WHEN 汇总时间窗为某月 THE SYSTEM SHALL 只计落在窗内的笔（`count` 与明细条数一致），且只返回有数据的桶
- 反例：用 `¥` 浮点相加出现 `0.01` 偏差 → 不算做成
- 反例：各桶之和 ≠ 总计 → 不算做成
- 反例：月窗边界多一笔/少一笔 → 不算做成

#### R13 越权隔离

- [ ] WHEN 用户 A 的 token 查询账目 THE SYSTEM SHALL 只返回 A 的账目，查不到 B 的任何行
- [ ] WHEN 请求 body/query 携带 `userId` THE SYSTEM SHALL 不采信该字段（归属只取 token；`forbidNonWhitelisted` 下多余字段一律 400）
- [ ] WHEN 未带有效 token THE SYSTEM SHALL 返回 HTTP 401 + `code 4010`，不读库不写库
- 反例：body 传 `userId` 就能读写他人账目 → 不算做成
- 反例：A 的 token 看到 B 的行 → 不算做成
- 反例：无 token 返回 200 + 空列表 → 不算做成（应 401）

#### R14 ASR 未配置降级

- [ ] WHEN 进入账本页且 `GET /api/ai/asr/health` 返回 `configured=false` THE SYSTEM SHALL 禁用麦克风按钮并显示一行「语音暂不可用」，手输仍可用
- [ ] WHEN 语音不可用 THE SYSTEM SHALL 不向用户展示任何技术错误（不出现 `5000` / 未配置 / 未开通 原文）
- [ ] WHEN ASR 返回 `code=4000`（音频过长/格式/没听清）THE SYSTEM SHALL 提示「说得有点长，分两句说」并允许重录
- [ ] WHEN 录音 <0.8s 或空音频 THE SYSTEM SHALL 提示「没听清，再说一次」并停留录音态可重按
- 反例：`configured=false` 时麦克风仍可按、按了报技术错误 → 不算做成
- 反例：把 `5000` 弹成「服务器错误」→ 不算做成
- 反例：语音不可用时把手输也藏掉 → 不算做成（不许死路）

#### R15 录音权限拒绝

- [ ] WHEN 用户拒绝录音授权 THE SYSTEM SHALL 不崩溃、不重复弹窗，并给出「去设置」与「手输」出口
- [ ] WHEN 用户从设置返回且已授权 THE SYSTEM SHALL 允许直接录音（无需重启小程序）
- 反例：拒绝后反复弹授权 → 不算做成
- 反例：拒绝后页面卡死或白屏 → 不算做成
- 反例：拒绝后连手输也进不去 → 不算做成

#### R16 端侧不留音频

- [ ] WHEN 识别成功 / 识别失败 / 用户放弃 三条路径任一结束 THE SYSTEM SHALL 使小程序临时目录无该次录音残留
- [ ] WHEN 处于重试缓存期 THE SYSTEM SHALL 临时录音 **≤1 条**
- [ ] WHEN 重传成功 THE SYSTEM SHALL 立即删除缓存并清空相关状态
- 反例：识别成功后临时文件仍在 → 不算做成
- 反例：重试缓存堆到 2 条以上 → 不算做成
- 反例：放弃后文件不删 → 不算做成

#### R17 服务端不落盘

- [ ] WHEN 服务端处理识别请求 THE SYSTEM SHALL 不存在任何音频写盘路径（代码层 0 处 `fs.write*` / 无流式落盘）
- [ ] WHEN 连续 10 次识别后 THE SYSTEM SHALL 目标机临时目录/上传目录无新增音频文件（before/after 对比取证）
- 反例：为排查问题把音频落盘 → 不算做成（且违反隐私承诺）
- 反例：上传目录出现 `.mp3`/`.wav` → 不算做成

#### R18 原文不泄露与字段上限

- [ ] WHEN 落库一笔 THE SYSTEM SHALL 使 `raw_text` 长度 ≤ **255** 个 Unicode 码点（PRD V15 的 60 **已作废**）
- [ ] WHEN `note` 超长 THE SYSTEM SHALL 按 **30** 码点截断（列宽 60 是余量，**不是**上限）
- [ ] WHEN 校验四个字符串字段 THE SYSTEM SHALL 使用同一真源常量 `note 30 / rawText 255 / modelId 64 / agentDefId 32`（DTO 与列宽不得各写裸数字）
- [ ] WHEN 端侧与服务端计长度 THE SYSTEM SHALL 按 **Unicode 码点**（emoji 计 1，不得切半）
- [ ] WHEN 返回列表 / 汇总接口 THE SYSTEM SHALL 不含 `raw_text` 及任何用户不可见字段
- [ ] WHEN 生成 `note` THE SYSTEM SHALL 不默认填 ASR 原文（原文只在「点开看全文」处展示）；`note` 为空时用类目中文名
- 反例：给 `rawText` 补 `@MaxLength(60)`「修成 PRD 口径」→ 不算做成（会把长句截断、纠错样本失真）
- 反例：列表接口带出 `raw_text` → 不算做成
- 反例：`note` 默认 = ASR 原文 → 不算做成
- 反例：按 UTF-16 计数把 emoji 切半 → 不算做成
- 反例：DTO 写裸 `255`、entity 写裸 `255` 两处各写一遍 → 不算做成（会漂移）

#### R19 零回归

- [ ] WHEN 本功能合入后访问 首页 / 发现 / 新概念英语 / 收藏 四页 THE SYSTEM SHALL 行为与改动前一致（无新增报错、无交互变化、无布局错位）
- [ ] WHEN 记录回归结论 THE SYSTEM SHALL 列出**实际跑过的用例清单**（`tests/` 下通过项逐条列出），不得只写「e2e 全绿」
- [ ] WHEN agent 定义被写入 THE SYSTEM SHALL 使 `keywords` 恰 5 个且 `streaming=false`（防在翻译/合同会话里抢路由、防半截 JSON 推给端侧）
- 反例：只写「全绿」无清单 → 不算做成
- 反例：发现页新增记账入口导致原卡片错位 → 不算做成
- 反例：`keywords` 用了 16 词旧表 → 不算做成（K-15）

#### R20 改 / 删已记账目 —— **未落地，不进「已达成」**

**PRD 原口径（V12，P0）**：已记条目可改金额/分类/时间/备注并立即反映到合计；左滑删除后合计与列表同步；改删后重进页面仍是新值（非仅前端内存）。

**现状**：后端**无** PATCH / PUT / DELETE 路由（`ledger.controller.ts` 只有 6 条 GET/POST，T7 已决「不补」）；端侧无改删入口。⇒ 本需求**未落地**。

**EARS 无法套用的原因**：EARS 只能约束「系统应做什么」，本需求当前是**负向事实**（系统不提供该能力）。强行写成 `WHEN 用户改金额 THE SYSTEM SHALL …` 会造出一条**永远为假**的判据，后续读者按它验收会得出「全部失败」的错误结论。故本文件只记事实与处置，不出判据。

- [ ] 本 spec 处置：列入 NG-1（不做）+ §0.4 DR-1 已知缺口；**不勾选、不写通过、不进任何「已达成」计数**
- 反向反例（**读的人最容易犯的错**）：把 V12 写成「已实现」→ 不算做成（本 spec 存在的首要目的之一就是拦住这条）
- 反向反例：顺手补个 `DELETE` 而不动 summary 口径、批次身份（K-01/K-02）与软删/唯一索引的关系 → 不算做成
- 若要真做：**先立新 feature**（改删是独立能力面），再解决三件事：① summary 重算口径 ② 「批次内容 = 首次提交」与单笔变更的冲突 ③ `deleted_at` 与 `uniq_ledger_user_client` / `idx_ledger_user_batch` 的关系（均未设计）

### 3.3 EARS 套不上的地方（照实标注）

| 位置 | 为什么套不上 | 处理 |
|---|---|---|
| R20（V12） | 现状是「系统不提供」的负向事实，写成 EARS 会造出永远为假的判据 | 只记事实 + 处置，不出判据 |
| R02 的「emoji 计 1」 | 属**计数口径**而非行为触发，本质是 `@MaxLength` 语义 | 并入 `WHEN 输入到上限` 的条件里，不单列 |
| R07 的「用例数 ≥30」 | 是**测试集规模**要求，不是单次运行行为 | 写成 `WHEN 执行用例集 THE SYSTEM SHALL 全绿且 ≥30`，以 jest 为判定器 |
| NG-1…NG-12 | 非目标本身不产生系统行为 | 用编号表表达，不套 EARS |

### 3.4 反例汇总（不算做成）

- 说「午饭三十五」**直接落库**、不经确认卡
- 解析失败落 `0` 元账 / 把「没听清」说成「记账成功」
- 备注能输 60 字 / emoji 被切半
- 给 `rawText` 补 `@MaxLength(60)`「对齐 PRD」
- 同 `batchId` 重传新增行 / 内容不同返回 409
- 单笔连点记两笔 / 按内容去重把两笔真实消费合成一笔
- 2 笔批次第 2 行 1062 整批回滚
- 列表接口带出 `raw_text`
- 无 token 返回 200 空列表
- 「上上周三」被判 `day`
- 10 位秒值当毫秒、落 1970 且无告警
- 改 / 删被写成「已实现」
- 只写「e2e 全绿」而无用例清单

### 3.5 验证层级（防「已过」误读）

| 层级 | 含义 | 本 spec 里的覆盖情况 |
|---|---|---|
| **U**（单测） | 仓内 jest 可跑，`servers/ai-service/src/ledger/*.spec.ts` | R07、R08、R18 |
| **L**（local 运行态） | local 服务已起、路由可达 | R01、R02（**仅「服务端按码点计数」与「提交组装时截断」这半条**可证）、R03、R04、R09、R10、R11、R12、R13、R14 |
| **M**（真机） | 需真机目视，模拟器测不出 | R15（V6 类）；R01 的「3 秒」真机口径**未取**（见 §5 Q4） |
| **D**（dev/prod） | **全部未覆盖**：dev/prod 无 ledger 路由（`code 4040`） | 无一条需求有 D 层证据（K-08） |
| —（未验） | 无一手证据 | R05（RA-1 已降「未落地」）、R06、R16、R17（取证未做）、R19；另 **R02 拆出的端侧半条**：①「emoji 不切半」②「输入期到 30 停止接受输入」—— **端侧 UI 行为，local 服务端证不了，需真机目视**（RA-4） |

> 🔴 **判据口径（K-07）**：判通过只看 **body `code` + 分层 HTTP 状态**。ledger 路由挂类级 `LedgerHttpStatusFilter` ⇒ 400/401/405/409 是**真状态码**；但同仓**其它**服务仍是 `HTTP 200 + code`。因此：
> - 在 ledger 路由上：`code===0` 且 HTTP 2xx 才算过；
> - `4040` 恒 200 **不是 bug**，它意味着「dev/prod 没这条路由」，**不构成任何通过证据**。

---

## 4. 术语表

| 术语 | 定义 | 备注 |
|---|---|---|
| **批次**（batch） | 用户「一次确认」提交的一小组账目，1..5 笔 | 批次幂等的单位；载体是 `ledger_batches` 表 |
| **单笔**（entry） | 一条账目 | 载体是 `ledger_entries` 一行 |
| `clientId` | 端侧生成的 **uuid v4**，单笔幂等键 ⇒ `UNIQUE(user_id, client_id)` | 连点/重传只落一笔 |
| `batchId` | 端侧生成的 **uuid v4**，批次幂等键 ⇒ `ledger_batches` PK `(user_id, batch_id)` | 同 `batchId` 恒返首批 |
| `idempotentHit` | 响应布尔字段：本次是否为幂等命中（未新增任何行） | `true` 时 `ids` 为**首次**那批 |
| **normalize** | 把 agent 输出的 final JSON 归一化成 `LedgerDraft` 的**纯计算**过程，不落库 | 纯函数在 `ledger-normalize.ts`；接口 `POST /api/ai/ledger/normalize` |
| **draft** | 归一化产物，供确认卡渲染；含 `intent`/金额/方向/类目/`occurredAtMs`/`note`/`warnings` | 落库前唯一数据形态 |
| `pin` | 日期判定用的字符串：**剥掉时段词后**的文本 | K-10：解析用 `pin` |
| `raw` | 原文回填用的字符串：用户原话（含时段词） | K-10：回填用 `raw`；两者不是同一变量 |
| `date_precision` | 日期精度（`day` / `month` / `none`），**只在 draft 层存在** | K-13：**不建列**；落库只有 `occurred_at_ms` |
| `occurredAtMs` | 账目发生时刻，UTC epoch **毫秒**；month 级为 `null` | K-11：不晚于 `clientTs` |
| `clientTs` | 端侧按下录音的时刻，UTC epoch **毫秒**；归一化里唯一的「现在」 | K-09：合法区间 `1e12 ~ 4.1e12` |
| `future` | `true` = 换算结果晚于当前 ⇒ 已落当日 `00:00` | 卡上强制展开日期 |
| `intent` | agent 输出意图，白名单 5 值：`record` / `multi` / `query` / `clarify` / `not_ledger`；白名单外按 `clarify` | `ledger-normalize.ts:71` |
| `direction` | 收支方向 `expense` / `income`；**无 DEFAULT**，可空列 + `CHECK NOT NULL` | K-13 |
| `categoryCode` | 类目码，白名单 **10 个**（9 支出含 `other` + `salary`）；`salary` 仅 `income` | 白名单外 → `other` |
| `parsePath` | `rule` / `llm` / `manual` —— 记录该笔走哪条解析路径，用于评估兜底占比 | 落库列 |
| `asrChannel` | `self` / `none` —— 是否经小程序自有语音通道 | 落库列 |
| `agentDefId` | agent 定义 id，固定 `'ledger'`，为多 agent 留位 | 列宽 32 |
| **确认卡** | 录音后升起的半屏可编辑卡片，落库前唯一确认面 | 复用 `action-drawer` 交互惯例 |
| **手输** | 手动录入表单，字段与确认卡同构；**常驻可见**，不是失败态出口 | PRD §2.2 |
| **原文**（ASR 原文） | 语音识别出的原始文本，存 `raw_text`；只在「点开看全文」处展示 | 不默认进 `note` |

---

## 5. 待确认（只列真正未定项，每条带默认建议）

| 编号 | 事项 | 默认建议 | 阻塞面 |
|---|---|---|---|
| Q1 | **审核类目风险如何处置**（小程序主体能力是英语学习，新增记账有「功能与类目不符」驳回风险） | 属「该不该做」，不由本角色裁决。**在此之前本 spec 状态保持「实施中」，不做任何上架动作**（NG-2） | 决定「能不能发布」，不阻塞 spec 内容 |
| Q2 | **`note` 截断的文案责任在端还是服务端**：端侧目前**在提交组装时** `.slice(0,30)` 兜底截断（RA-3 订正：**输入框本身无截断**、无字数显示），用户不知道被截了 | 端侧卡面实时字数（`x/30`）+ 到 30 停止输入（不静默截）；服务端只做兜底拒收。**端侧负责体验，服务端负责契约** | 只影响 R02/R18 的验收措辞，不改数值 |
| Q3 | **V12 改删是否立项** | **不立项**。若确需，另开 feature 并先解决 summary 口径 / 批次语义 / 软删与唯一索引三件事 | 影响 V12 是否留在「未落地」 |
| Q4 | **V1「3 秒内出现确认卡」的真机口径谁来取** | 由测试角色在真机上取一次并回写本文件 R01 的验证层级（`L` → `M`）。**本轮不取，按「未取」记** | 决定 R01 能否从「L」升级 |
| Q5 | **dev/prod 何时上 ledger 路由** | 交发布角色，与本 spec 无关；但**在未上之前任何判据都不得标 `D` 层通过** | 决定 feature 状态能否改「已实现」 |
| Q6 | **端侧 `.slice(0,30)` 是否改成按码点截断**（会把 emoji 切半，与 K-06 的服务端口径不一致） | 建议改，但属代码改动（本单不做），另开修复卡 | 影响 R18 端侧一条判据能否勾选 |

---

## 6. 变更日志

| 日期 | 版本 | 变更 | 来源 |
|---|---|---|---|
| 2026-12-09 | 首版 | 新建本 spec。承接 PRD 16 条判据行（V1–V15，含 V9a/V9b）+ 新增 4 条契约面需求（R08–R11），共 **20 条**；固化 **18 条**已冻结口径（K-01…K-14 + K-15…K-18）；**PRD V15 的 `raw_text ≤60` 作废，以 255 为准**（M12 / K-16）；**V12 改删按现状记「未落地」**，不写成通过（T7 / K-14）；feature 状态填「实施中」（dev/prod 无 ledger 路由） | `345-记账SDD缺口盘点与补齐路径-rd-product.md` + PRD `00-设计方案.md` + 4 份 M0 契约（S1–S4） |
| 2026-12-09 | 订正 | 2026-12-09 订正：R02/R05/R11 判据降级与措辞修正（依据 design 批2 的 RA-1…RA-5 核查），不改任何数值口径 | `design.md` §9 G-2 / G-3；端侧一手复核：`services/ledger.ts:4`（无续传）、`:271`（提交组装时 `.slice(0,30)`）、`packageLedger/pages/ledger/index/index.wxml:15`（`maxlength="200"` 属语音文本框）；服务端 `dto/batch-create-ledger-entries.dto.ts:31`（`@ArrayMaxSize(5)`） |

---

## 附：指针表（真源在哪，本文件不复制正文）

| 主题 | 路径 | 一句话 |
|---|---|---|
| SDD 缺口盘点与补齐路径 | `30-任务产物/2026-12-07-记账产品本地部署/345-记账SDD缺口盘点与补齐路径-rd-product.md` | 四件产物全缺的性质判定、14 条口径清单、分批估档 |
| 需求真源（PRD） | `30-任务产物/2026-11-27-大橙子小程序语音记账功能设计/00-设计方案.md` | §0 一页结论、§2.2 MVP 边界、§2.5 失败降级矩阵、§5 V 判据、§6 拆卡 |
| 批次幂等语义 A | `30-任务产物/2026-12-07-记账产品本地部署/327-batchId幂等语义裁决-rd-product.md` | 为什么「不比内容」 |
| `note` 长度裁决 | `30-任务产物/2026-12-07-记账产品本地部署/337-note长度口径裁决-rd-product.md` | 30 是产品口径、60 是余量 |
| 四字段上限 | `30-任务产物/2026-12-07-记账产品本地部署/339-4字段长度上限-rd-engineer.md` | 唯一真源常量的由来 |
| 码点计数更正 | `30-任务产物/2026-12-07-记账产品本地部署/342-339修后重证-rd-tester.md` | K-1 更正 UTF-16 旧表述 |
| 线上端侧量级证据 | `30-任务产物/2026-12-07-记账产品本地部署/124-线上端侧量级证据可取性勘察-rd-releaser.md` | `4040` vs `404`、HTTP 分层语义 |
| 建表契约 | `docs/development/reports/2026-12-07-记账M0-S1-ledger_entries建表契约.md` | 字段契约、五处修订、执行方式 |
| 归一化契约 | `docs/development/reports/2026-12-07-记账M0-S2-ledger-normalize契约.md` | 金额顺序、日期阶梯、三段构造 |
| agent 定义契约 | `docs/development/reports/2026-12-07-记账M0-S3-ledger-agent定义契约.md` | `keywords` 5 个、`streaming=false`、`seed()` |
| normalize 接口契约 | `docs/development/reports/2026-12-07-记账M0-S4-normalize接口契约.md` | 路由、请求 DTO、`clientTs` 区间、码→HTTP |
| 原型与交互取舍 | `docs/ui/prototypes/ledger-minigram-设计决策记录-v2.md` | 14 屏 IA、T1–T8（含 T7 不补 PATCH/DELETE） |
| SDD 规则真源 | `~/AiWorkspace/20-私域资产/规格驱动开发SDD-SOP.md` | §2 命名 / §3 状态 / §4 章节 |
