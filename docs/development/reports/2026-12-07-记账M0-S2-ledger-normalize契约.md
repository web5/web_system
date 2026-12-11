# 记账 M0 · S2 `ledger-normalize` 归一化契约

> 2026-12-07 ｜ 性质：**S2 纯函数契约草案**（process-gate 流程凭证）
> 范围：`servers/ai-service/src/ledger/ledger-normalize.ts` + `ledger-normalize.spec.ts`。**纯函数，无 DB / 无网络 / 无 IO，时间基准 `clientTs` 由入参注入、不读系统时钟。**
> 口径真源（只读，已冻结）：`11-记账Agent与落地科豆AI-2026-11-27.md` §0.1 M1–M75 与 §4 九步；`78-M0契约实施方案-2026-11-30.md` §2.3/§2.4；`82-时间精度评估-2026-11-30.md` §1.1/§2.1/§3.2/§3.3；`83-时段规则收敛改动单-2026-11-30.md` §1.2；`14-systemPrompt终稿-ledger-2026-11-27.md` §1【日期】词表；`77-落码前置决策包` §3.2 类目表。

---

## 1. 函数签名

```ts
normalizeLedger(input: NormalizeInput): NormalizeResult
```

| 入参 | 类型 | 说明 |
|---|---|---|
| `agentJson` | `string \| RawAgentPayload` | agent `final` 原文（字符串优先：需兼容 ```json 围栏与前后杂字，`11` §4 步骤 1） |
| `rawText` | `string` | ASR 原文（落 `raw_text`，M0 不做交叉核对） |
| `clientTs` | `number` | 端侧按下录音的 UTC epoch ms —— **唯一的「现在」**，函数内不读系统时间 |
| `tzOffsetMin` | `number?` | 默认 `480`（Asia/Shanghai） |

`NormalizeResult = { draft: LedgerDraft; warnings: WarningCode[] }`，与 `78` §2.4 的 `data.draft` / `data.warnings` 逐字对齐。

## 2. 金额（`11` M25 / M30 / M56）

🔴 **判定顺序不可交换：先判 `null`，再判范围。**

```ts
if (v === null || v === undefined) -> 合法缺失（不丢弃、不降级、不当 0）
else if (!Number.isInteger(v))    -> 拒收（小数分）
else if (v < 0 || v > 1e8)        -> 越界
else                              -> 合法（含 0）
```

| 情形 | 处理 | 依据 |
|---|---|---|
| `null` / 缺省 | **合法缺失**：`amountCents` 保留 `null`；`intent=record` 时**整条拒收**（抛 `LedgerNormalizeError('amount_missing')`，S4 映射 4xx） | M25 / M56 |
| `0` | **合法金额**（免费领取 / 0 元挂号），与「缺失」严格区分 | M25 / M30 |
| 负数 / `> 1e8` | 该笔降级 clarify（`amountCents=null` + `warning:amount_out_of_range`） | `11` §4 步骤 3 |
| 小数分（非整数） | 拒收（`Number.isInteger` 不过） | M25 |
| 上限 `1e8` 恰好 | 合法（闭区间） | M30 |

> 顺序反了（先判范围后判 null）会把 `null` 当 `0` 或当越界丢掉 → pendingDraft 落空 → 整条多轮补全白做（M25 原文）。

## 3. 方向（`11` M43 / M72）

| `intent` | `direction: null` | 处置 |
|---|---|---|
| `clarify` | ✅ 放行 | 不出卡，文本追问；`amountCents` 与已抽到的 `categoryCode`/`date_raw`/`note` **必须保留**（M43：绝不许用「方向不知道」顶替「金额不知道」） |
| `multi` | ❌ 禁 | **整句降级 `clarify`**（不是把该笔置 null —— 确认卡没有方向切换入口，M72 一手证据 `02-原型稿:410-417`） |
| `record` | ❌ 禁 | 整句降级 `clarify` |

## 4. 日期判定阶梯（`11` M75，**顺序不可交换**）

```
0      剥时段      → 记下时段词位置，得到 pin；date_raw 回填仍用「原始整串 raw」
0-bis  排除集      → 在 pin 上判，命中即 fallback
1      日号族      → day
2      月级时基    → month（occurredAtMs = null，M31）
3      日级时基    → day
4      纯时段      → date_raw=""、precision=none、dateResolved=false、时段进 time_raw
5      都没有      → date_raw=""、precision=none、落今天
```

🔴 **0 必须先于 0-bis**：时段词可插在排除词中间（`上上周晚上三`），针对原始串的排除规则会漏判 → 剥后成 `上上周三` 却已过闸 → 落日号族判 `day`，**差一整周且完全静默**。
🔴 **0-bis 必须先于 1**：否则 `上上周三` 里的 `周三` 被判 `day`，抽出 `date_raw="上周三"`（M74）。
🔴 **解析用 `pin`、回填用 `raw`**，两者不是同一个变量。

| 族 | 成员（`14` §1） |
|---|---|
| 时基词 | 今天 / 昨天 / 前天 / 大前天 / 明天 / 后天 / 刚才 / 刚 / 刚刚 / 上个月 / 这个月 / `N月` |
| 时段词 | 早上 / 上午 / 中午 / 下午 / 晚上 / 夜里 / 凌晨 |
| 周内词 | 周X / 上周X / 这周X / 上礼拜X / 上个星期X |
| 其它 | 月初 / 月底（month）、`N天前`（day）、`N月N号`/`N月N日`、`上个月N号` |
| **排除集** | ① `上上周X`/`上上礼拜X`/`上上个星期X` ② 裸 `N号`（前一字≠月且同句无 `N月`/`上个月`/`这个月`） ③ 裸 `礼拜X`（无「上」）／`前个星期X`／`前个礼拜X`／`上上上周X` |

**边界锚定（M74）**：命中词前一字不得是 `上/个/今/明/昨/前/后`，后一字不得是 `号/日/天`。
**最长优先（M60）**：`N月N号` > `N月`；`上个月五号` > `上个月`；`昨天晚上` > `昨天`。
**fallback 后果**：`date_raw=""` + `date_precision="none"` + `confidence < 0.6` + `dateFromFallback`。**金额与分类照抽、整笔不丢**（M75 0-bis）。

## 5. `occurred_at_ms` 三段构造（`82` §3.2 / `83` §1.2）

```
① 有钟点  → 日期 + 用户钟点        （「下午三点半」→ 15:30）
② 只有时段 → 日期 + 该档代表整点    （上午 09:00 / 中午 12:00 / 下午 15:00 / 晚上 19:00 / 凌晨 00:00）
③ 都没有  → 当场记（dateLocal == clientTs 本地日）取 clientTs 所属档；
             补记（≠ 当天）或落凌晨 → 当日 00:00 + none
```
优先级：**钟点 > 时段 > 当场推断 > 无**。
🔴 **不造未来时间**（C1 甲，2026-12-07 用户拍板，见 `C1-C2-决策记录.md`）：`occurredAtMs` **不晚于** `clientTs` 即可、**不必等于**。若钟点/时段整点 **> `clientTs`** → 落该日 `00:00` + `timePeriod='none'` + `future=true`（符合 `82` §2.1「宁可不显示时段，也不硬塞」）。
🔴 **自洽由构造保证**：`timePeriod` 一律由**最终 `occurredAtMs` 的时分反推**，不与时刻并行赋值 —— 否则会出现旧实现的「落 12:27 却标 evening」。
月级（`month`）→ `occurredAtMs = null`（M31）。

## 6. 其它字段

| 字段 | 规则 | 依据 |
|---|---|---|
| `intent` | 白名单外 → 按 `clarify` + `warning:intent_invalid` | `11` §4 步骤 2 |
| `categoryCode` | 10 code 白名单外 → `other` + `category_fallback`；`salary` 仅 `direction=income` | `77` §3.2 |
| `note` | 截断 30 字符（`339` 起；与 DTO `LEDGER_FIELD_MAX.note` 同值，原 60 已废止）；空则用类目中文名 | `11` §4 步骤 8 + `337` 产品口径 |
| `future` | 换算结果 > 今天 → `true`（保留，卡强制展开日期） | `11` §4 步骤 6 |
| `dateResolved` | 日期解析成功与否；`false` → 端侧标「日期没听清」 | `11` §4 步骤 5 |

## 7. 明确不在 S2 范围（照实列）

- `11` §4 步骤 1 的「降级规则解析」（JSON 解析失败时的兜底）—— M0 只做抛错，兜底留后。
- `11` §4 步骤 4「原文抽数字与金额量级交叉核对」—— 非 S2 判据清单项，留 S4/V 层。
- 落库（`POST /entries`）、agent 定义、接口层均属 S3/S4。

## 8. 验收判据

`npx jest` 跑 `src/ledger`：**用例 ≥30 且全绿**；并做**变异验证** —— 把 M75 阶梯中「排除集」与「日号族」对调，必须有测试转红，还原后复绿。
