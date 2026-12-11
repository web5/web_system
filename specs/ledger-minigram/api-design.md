# 记账小程序 · 接口契约（api-design）

> 状态：实施中 ｜ 2026-12-09
> 服务：`servers/ai-service/src/ledger/`（controller 注册路径基 `ai/ledger`）+ `servers/gateway`（**零改动**，整体转发 `/api/ai/*`）
> 提取方式：**手工提取**（生成器不可用，理由与逐条出处见 §0）
> 上游：需求判据见 `requirements.md` §3；方案与数据模型见 `design.md` §4
> 效力范围：local 运行态 + 单测。**dev/prod 未部署本路由**（返回 `code 4040`），本文不声明上线 / 发布 / 验收通过。

---

## 0. 本文档怎么来的（先读这一节，避免把它当生成产物）

### 0.1 与 `gen-api-design.mjs` 的关系：**本文是手写的，不是生成器产物**

| 项 | 事实（一手） |
|---|---|
| 生成器存在 | `scripts/gen-api-design.mjs`（SOP §2.1.1 第 2 条提到的接口契约型产物生成器） |
| 但它**不能**用于本 feature | 其 `main()` 无任何 `argv` 解析，只按 `servers/<svc>` 遍历并为**每个服务**固定写 `specs/<svc>/api-design.md`。`ledger` 是 `ai-service` 内的**模块**，不是独立服务；且生成器落点是 `specs/ai-service/`，不是 `specs/ledger-minigram/` |
| 强行运行的后果 | 会重写 `specs/ai-service/api-design.md` 等 12 个已存在的服务级契约文件 —— 越出本次任务「只新建两个文件」的硬边界 |
| 故本文口径 | **逐条从实际代码提取**，每条接口标「提取自 `<文件:行>`」。字段级 schema 以代码为准，不以任何历史契约文档为准 |
| 生成时间 | 2026-12-09（手工提取，无生成时间戳） |

### 0.2 真相源优先级（与 `requirements.md` §0 同一口径）

```
代码/迁移  >  本文（接口契约）  >  历史契约文档（S1–S4 / L2 / P1 实施凭证）
```

历史契约只作旁证，**不复制正文**（指针见 §9）。本文若与代码不一致，以代码为准并回改本文。

### 0.3 提取清单（读了哪些文件的哪些行）

| # | 文件 | 用途 |
|---|---|---|
| 1 | `servers/ai-service/src/ledger/ledger.controller.ts`（全文 299 行） | 6 条路由、类级鉴权与过滤器、异常→响应映射 |
| 2 | `…/ledger/dto/*.dto.ts`（5 份） | 请求字段、值域、默认值、校验文案 |
| 3 | `…/ledger/ledger-errors.ts` | 拒收码 → HTTP / 文案；`failedIndexes`；409 冲突 |
| 4 | `…/ledger/ledger-field-limits.ts` | 四字符串字段上限唯一真源 |
| 5 | `…/ledger/ledger.service.ts`（741 行，读 `create`/`list`/`summary`/`createBatch`/`toIdempotentResult`） | 成功响应 `data` 的真实形状 |
| 6 | `…/ledger/ledger-normalize.ts`（`NormalizedEntry`/`LedgerDraft`/`WarningCode`/`LedgerNormalizeErrorCode`） | `normalize` 出参与码表 |
| 7 | `servers/ai-service/src/common/filters/unified-exception.filter.ts` | **全局**异常信封与 `4040` 恒 200 的机制 |
| 8 | `servers/ai-service/src/main.ts` | `ValidationPipe({whitelist, transform, forbidNonWhitelisted})` 全局策略 |
| 9 | `servers/ai-service/src/auth/auth.guard.ts` | 缺 token → `UnauthorizedException` |

---

## 1. 路径口径：端侧 / 网关 / 服务内

| 层 | 形态 | 依据 |
|---|---|---|
| controller 注册基 | `ai/ledger` | `ledger.controller.ts:119` `@Controller('ai/ledger')` |
| 服务内实际路径 | `/ai/ledger/*`（服务端口 6003） | 同上 |
| 网关外部前缀 | `/api/ai` | `gateway/src/proxy/proxy.controller.ts` 把 `/api/ai/*` 整体转发到 ai-service |
| **端侧实际调用** | `**/api/ai/ledger/*`** | 上文两行合成；网关**零改动**（写成 `/api/ledger` 会落网关 404 兜底） |

> 🔴 路由基必须是 `ai/ledger` 而不是 `ledger`。这是网关转发规则决定的，不是命名偏好。

---

## 2. 统一响应信封

**所有**响应（成功与失败）都是同一形状，**HTTP 状态码不参与表达业务结果**（例外见 §3.2）：

```json
{ "code": 0, "message": "success", "data": { } }
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `code` | number | 业务码，见 §3。**判据只看这个字段** |
| `message` | string | 成功恒 `"success"`；失败是人话文案（可直接展示给用户，**不含**表名 / 索引名 / 列名 / `clientId` / DB 原文） |
| `data` | object \| null | 成功时为业务数据；失败时为 `null` 或**机器可读的附加信息**（`reason` / `failedIndexes`） |

> `message` 的人话属性是**契约的一部分**：R03 / R11 要求端侧不得把英文 `reason` 或 DB 原文直出给用户，故服务端必须给出可直接展示的中文文案。

---

## 3. 码表与 HTTP 状态分层（本文件最重要的一节）

### 3.1 码表（`code`）

| code | 语义 | 谁产生 | 本模块可达 |
|---|---|---|---|
| `0` | 成功 | controller 正常返回 | ✅ 6 条路由通用 |
| `4000` | 请求不合契约（参数/字段/reason 拒收） | ① `LedgerHttpStatusFilter` 把 HTTP 400 映射为 4000；② controller 显式返回 4000（金额越界 / 字段超长 / 批量 `failedIndexes`）；③ `normalize` 的 `code: status * 10` | ✅ |
| `4010` | 未认证 / 令牌无效 | `AuthGuard` 抛 `UnauthorizedException` → `LedgerHttpStatusFilter` 映射 | ✅ |
| `4040` | 路由不存在 | 全局 `UnifiedExceptionFilter` 把 HTTP 404 映射为 4040 | ⚠️ 仅「路由未注册」时（见 §3.3） |
| `4050` | 方法不允许 | `LedgerHttpStatusFilter` 把 HTTP 405 映射为 4050 | ✅ 仅 `GET /normalize` |
| `4090` | 并发冲突，**可重试** | controller 捕获 `LedgerBatchConflictError` 显式返回 | ✅ 仅 `POST /entries/batch` |
| `5000` | 服务端故障 | 两个过滤器对未捕获异常 / 非 HttpException 均落 5000 | ✅ |
| `4030` | 无权限 | 全局 `UnifiedExceptionFilter:47-52` 的 `FORBIDDEN` 分支 | ❌ 本模块**不产生**（无 403 语义；越权由「只取 token」+ 401 表达） |

### 3.2 HTTP 状态分层语义（**不要拿 http_code 单独下结论**）

本仓有**两个**异常过滤器，作用面不同：

| 过滤器 | 作用面 | 行为 | 依据 |
|---|---|---|---|
| `UnifiedExceptionFilter` | **全局**（`main.ts` `useGlobalFilters`），ai-service 所有路由 | **恒** `response.status(HttpStatus.OK)`，业务码只写进 body 的 `code` | `common/filters/unified-exception.filter.ts:57` |
| `LedgerHttpStatusFilter` | **仅** `LedgerController` 类级 `@UseFilters` | 保留**真** HTTP 状态码（400/401/404/405/409/500），body 仍同信封 | `ledger.controller.ts:59-105`（`@UseFilters` 在 `:121`） |

⇒ 分层结论：

| 路由 | HTTP 状态 | 判据怎么下 |
|---|---|---|
| **本模块 6 条 ledger 路由** | DTO 校验失败 = **真 400**；缺 token = **真 401**；`GET /normalize` = **真 405**；批量冲突 = **真 409**；未捕获 = **真 500** | `code === 0` **且** HTTP 2xx 才算成功；失败时 `code` 与 http_code **应同时**符合上表 |
| ai-service **其它**路由（如 `asr/health`） | 绝大多数是 **HTTP 200 + body code** | 只能看 `code`，看 http_code 会得出错误结论 |
| 路由**根本不存在**（如 dev/prod 的 ledger） | **HTTP 200 + code 4040** | 见 §3.3 |

🔴 **不要**把 `LedgerHttpStatusFilter`「统一修」成全局行为：那会把改动面从 1 个 controller 扩到整个 ai-service，破坏其它路由既有契约。

### 3.3 `4040` 恒 200 是**现状**，不是 bug

两条不同的「找不到」，**含义完全不同**：

| 现象 | 机制 | 含义 |
|---|---|---|
| `code 404`（网关层） | 网关没注册该路径段 | 路径写错 / 前缀不对 |
| `code 4040` + **HTTP 200** | 请求已被网关正确转发到下游 ai-service，但**该服务里没有这条路由** → Nest 抛 `NotFoundException` → 落**全局** `UnifiedExceptionFilter` → `:57` 恒 `status(OK)` | 「转发通了，下游没有这个接口」= **部署版本不含 ledger** |

- 代码可证的部分：未注册路由不走类级 `LedgerHttpStatusFilter`（类级过滤器只对已注册 handler 生效），故落全局那条路 → 200 + 4040。
- 实测结论的持有者：`124-线上端侧量级证据可取性勘察-rd-releaser.md` §3.8（本文件未重新取数）。
- 🔴 **`4040` 不构成任何通过证据**：它一行 ledger 代码都没跑到。把它当缺陷去「修」会去改网关兜底逻辑，方向全错。

### 3.4 一句话判据（写进任何测试断言前先读这句）

> **判据只看 body 的 `code`。** ledger 路由上 `code === 0` 且 HTTP 2xx 才算过；非 ledger 路由只能看 `code`；`4040` 恒 200 意味着「路由不在」，既不是通过也不是失败。

---

## 4. 接口清单（6 条，无 PATCH / PUT / DELETE）

统一前提：类级 `@UseGuards(AuthGuard)` + `@UseFilters(LedgerHttpStatusFilter)`（`ledger.controller.ts:120-121`）⇒ **全部需要 `Authorization: Bearer <token>`**，无 token 一律 401 / `4010`。

用户归属一律取 `req.user.id`；**请求体/查询参数不接受 `userId`**，且全局 `forbidNonWhitelisted: true`（`main.ts:37-42`）下多传未声明字段会直接 400。

---

### 4.1 `GET /api/ai/ledger/normalize` —— 显式 405 占位

| 项 | 内容 |
|---|---|
| 提取自 | `ledger.controller.ts:133-137` |
| 鉴权 | Bearer（继承类级） |
| 请求体 | 无 |
| 成功响应 | **不存在**（恒失败） |
| 失败响应 | `HTTP 405` + `{ code: 4050, message: "normalize 只接受 POST", data: null }` |

**存在理由**：HTTP 语义正确（路径存在、只允许 POST），且让「方法不匹配」不被 Nest 回落成 404 —— 否则 404 会被误读成「路由写错」。**没有副作用，不读库**。

---

### 4.2 `POST /api/ai/ledger/normalize` —— agent final JSON → 归一化 draft（纯计算，不落库）

| 项 | 内容 |
|---|---|
| 提取自 | `ledger.controller.ts:139-167`；DTO `dto/normalize-ledger.dto.ts`；出参 `ledger-normalize.ts:140-170` |
| 鉴权 | Bearer |
| 副作用 | **无**（纯函数计算，不写库；`user.id` 只进日志） |
| 成功 | `HTTP 200` + `code 0` |

**请求体 `NormalizeLedgerDto`**

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `agentJson` | `string \| object` | 是 | agent `final` 原文（主形态，允许 ` ```json ` 围栏与前后杂字）；也接受已解析对象。两种形态都不接数组/数字/null |
| `rawText` | `string` | 否 | ASR 原文，用于量级交叉核对；缺失不阻断 |
| `clientTs` | `int` | 是 | 端侧按下录音的 UTC epoch **毫秒**。合法区间 **`1e12 ~ 4.1e12`**（`normalize-ledger.dto.ts:55-56`）。10 位秒值 → **400**，服务端不做 ×1000 兼容 |
| `tzOffsetMin` | `int` | 否 | 时区偏移分钟，范围 `-720 ~ 840`，默认 `480` |

**成功响应 `data`**

```json
{
  "draft": {
    "intent": "record | multi | query | clarify | not_ledger",
    "entries": [ /* NormalizedEntry，见下表 */ ],
    "question": "clarify 的追问话术",
    "queryRange": "query 的时间范围原词",
    "confidence": 0.0
  },
  "warnings": ["amount_missing | intent_invalid | category_fallback | date_unresolved | magnitude_mismatch | amount_out_of_range"]
}
```

**`draft.entries[]`（`NormalizedEntry`，`ledger-normalize.ts:140-156`）**

| 字段 | 类型 | 说明 |
|---|---|---|
| `direction` | `'expense' \| 'income' \| null` | `null` 只在 `intent=clarify` 合法 |
| `amountCents` | `int \| null` | 整数分；**`0` 是合法金额**；`null` 表示未抽到 |
| `categoryCode` | 10 值枚举 | 白名单外回落 `other`（并带 `category_fallback` 警告） |
| `occurredAtMs` | `int \| null` | UTC epoch ms；**`month` 级为 `null`** |
| `tzOffsetMin` | `int` | 回显 |
| `note` | `string` | 已按 **30 码点**上限处理，不默认填 ASR 原文 |
| `confidence` | `number` | 0~1 |
| `future` | `boolean` | `true` = 换算结果晚于 `clientTs` ⇒ 已落当日 `00:00`（不造未来时间） |
| `dateResolved` | `boolean` | 日期是否解析成功 |
| `dateRaw` | `string` | **原文**（含时段词），用于卡面回填 |
| `timeRaw` | `string` | 时间原词 |
| `timePeriod` | `'morning'\|'noon'\|'afternoon'\|'evening'\|'none'` | 由最终时刻反推，不并行赋值 |
| `dateFromFallback` | `boolean` | 是否走了「落今天」兜底 |

> 注：`date_precision`（`day`/`month`/`none`）是**归一化中间态**，不在 `NormalizedEntry` 出参里，也**不建列**（见 `design.md` D-K13）。

**失败响应**

| 触发 | HTTP | code | `data` |
|---|---|---|---|
| 契约级拒收（4 个 `reason`） | **400** | **4000** | `{ "reason": "amount_missing \| direction_missing \| agent_json_invalid \| entries_empty" }` |
| DTO 校验失败（字段缺失 / `clientTs` 越界 / 多余字段） | 400 | 4000 | `null`，`message` 为校验文案数组 join |
| 缺 token / 令牌无效 | 401 | 4010 | `null` |

**4 个拒收码的文案（`ledger-errors.ts`，端侧可直接展示）**

| reason | message |
|---|---|
| `amount_missing` | 这笔没说金额，请再说一次 |
| `direction_missing` | 这笔没说是收入还是支出，请再说一次 |
| `agent_json_invalid` | 识别结果格式异常，请再说一次 |
| `entries_empty` | 这笔账没听清，请再说一次 |

> ⚠️ 实现细节：`normalize` 的失败 code 由 `code: status * 10` 计算（`ledger.controller.ts:163`），当前 `status` 恒 400 ⇒ 恒 4000。**不要**据此把其它状态推成 4001/4002。

---

### 4.3 `POST /api/ai/ledger/entries` —— 写一笔（`clientId` 幂等）

| 项 | 内容 |
|---|---|
| 提取自 | `ledger.controller.ts:175-212`；DTO `dto/create-ledger-entry.dto.ts`；出参 `ledger.service.ts:170-250` |
| 鉴权 | Bearer |
| 成功 | `HTTP 200` + `code 0` |

**请求体 `CreateLedgerEntryDto`**（收**归一化后**的字段，**不收** `agentJson`、服务端不做二次归一化）

| 字段 | 类型 | 必填 | 默认 | 校验 / 说明 |
|---|---|---|---|---|
| `clientId` | `string` | 是 | — | **uuid v4**；落库 `UNIQUE(user_id, client_id)` |
| `direction` | `'expense'\|'income'` | 是 | — | 必填，**禁静默默认**（DB 侧另有 `CHECK`） |
| `amountCents` | `int` | 是 | — | 整数分，`0` 合法，`@Min(0)` / `@Max(1e8)`（100 万元） |
| `occurredAtMs` | `int` | 是 | — | UTC epoch **ms**，区间 `1e12 ~ 4.1e12` |
| `clientTs` | `int` | 是 | — | 同区间；文案与 `/normalize` 逐字一致 |
| `note` | `string` | 否 | `''` | 上限 **30** 码点（列宽 60 是余量，不可利用） |
| `tzOffsetMin` | `int` | 否 | `480` | `-720 ~ 840` |
| `source` | `'voice'\|'manual'` | 否 | `'manual'` | 录入方式 |
| `parsePath` | `'rule'\|'llm'\|'manual'` | 否 | `'rule'` | 解析路径 |
| `asrChannel` | `'self'\|'none'` | 否 | `'none'` | 是否经自有语音通道 |
| `rawText` | `string` | 否 | `''` | 上限 **255** 码点；**不进任何出参** |
| `agentConfidence` | `number` | 否 | — | `0 ~ 1`（float，非 DECIMAL） |
| `categoryCode` | 10 值枚举 | 否 | `'other'` | 白名单外由 normalize 回落 |
| `modelId` | `string` | 否 | `''` | 上限 **64** 码点 |
| `fallbackUsed` | `0\|1` | 否 | `0` | `1` = 实际回落 |
| `agentDefId` | `string` | 否 | `'ledger'` | 上限 **32** 码点 |

**成功响应 `data`**

```json
{ "id": 123, "clientId": "9f1c…", "createdAt": "2026-12-09T02:04:31.000Z", "idempotentHit": false }
```

| 字段 | 说明 |
|---|---|
| `id` | 主键；声明类型为 `number`（`ledger.service.ts:172-175`），**bigint 实际 JSON 形态未取一手证据**（见 `design.md` Q-4） |
| `idempotentHit` | `false` = 本次新增；`true` = 同 `clientId` 已存在，**未新增任何行**，`id`/`createdAt` 为**首次**那笔 |
| `createdAt` | 落库时间（`Date` → JSON ISO 字符串）；**不是** `occurredAtMs` |

**失败响应**

| 触发 | HTTP | code | `data` |
|---|---|---|---|
| DTO 校验失败（含非 uuid4 `clientId`、`clientTs` 量级错、金额越界） | **400** | 4000 | `null` |
| DB 数值越界兜底（DTO 漏网） | **400** | 4000 | `{ "reason": "amount_out_of_range" }`，message = `金额超出可记账范围（单笔上限 100 万元），请核对后重试` |
| DB 字符串超长兜底（1406） | **400** | 4000 | `{ "reason": "field_too_long" }`，message = `输入内容超出长度上限，请精简后重试` |
| 缺 token | 401 | 4010 | `null` |

**幂等语义（单笔级）**

| 情形 | 行为 |
|---|---|
| 同 `clientId` 重传（含连点） | 返回首次那笔 + `idempotentHit: true`，**零新增** |
| 并发竞态（两请求同时过 `findOne` 空窗） | DB 唯一键 `1062` 兜底 → 回读既有行 → 仍按幂等成功返回 |
| 两个**不同** `clientId` 但内容完全相同 | 落**两笔**（幂等键是 `clientId`，不是内容） |

---

### 4.4 `POST /api/ai/ledger/entries/batch` —— 批量写（1..5 笔、批次幂等、整批回滚）

| 项 | 内容 |
|---|---|
| 提取自 | `ledger.controller.ts:221-272`；DTO `dto/batch-create-ledger-entries.dto.ts`；出参 `ledger.service.ts:382-…` + `toIdempotentResult` `:644-686` |
| 鉴权 | Bearer |
| 成功 | `HTTP 200` + `code 0`（写入成功**或**幂等命中） |

**请求体 `BatchCreateLedgerEntriesDto`**

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `batchId` | `string` | 是 | **uuid v4**；批次幂等键 |
| `entries` | `CreateLedgerEntryDto[]` | 是 | **1..5 笔**（`ArrayMinSize(1)` / `ArrayMaxSize(5)`）；逐笔字段同 §4.3 |

> 🔴 DTO 层**刻意不用** `@ValidateNested`：那样 ValidationPipe 会把「第 N 笔非法」折叠成一个笼统 400，拿不到 `failedIndexes`。逐笔校验在 service 内做，才能给出 0-based 下标。

**成功响应 `data`（`BatchCreateResult`）**

```json
{
  "batchId": "bbbb…",
  "ids": ["1","2","3"],
  "clientIds": ["…","…","…"],
  "idempotentHit": false,
  "createdAt": "2026-12-09T02:04:31.000Z",
  "hitBy": null
}
```

| 字段 | 说明 |
|---|---|
| `batchId` | 命中批次的**真实** `batch_id`。🔴 `hitBy='client'` 时是**既有行**的值（存量的单笔行 `batch_id` 为 `NULL` ⇒ 回 `null`），**不是**本次请求的 `batchId` —— 响应不宣称一个从未落库的批次 |
| `ids` | 该项批次的账目主键，**`string[]`**（避免 bigint 精度丢失）；顺序 = 请求 `clientIds` 顺序（命中时按回读还原） |
| `clientIds` | 与 `ids` 一一对应，顺序同请求 |
| `idempotentHit` | `true` = 幂等命中，**零新增行**；`ids`/`batchId` 均为**首次**那批 |
| `hitBy` | `'batch'` = 按 `batchId` 回读命中；`'client'` = 按 `clientId` 回读命中（兼容历史 `batch_id=NULL` 的行）；`idempotentHit=false` 时为 `null` |
| `createdAt` | 该批最早一行的落库时间 |

**`failedIndexes` 的形状（`ledger-errors.ts` `LedgerBatchInvalidError`）**

```json
{ "code": 4000, "message": "第 3 笔字段不合法，本批未记", "data": { "failedIndexes": [2] } }
```

| 项 | 规则 |
|---|---|
| 下标基数 | **0-based**（`failedIndexes: [2]` ⇒ 第 3 笔） |
| 类型 | `number[]`，可多项 |
| 两种 `kind` | `field` = 逐笔字段不合法；`duplicate_client_id` = **同一批内 `clientId` 重复** |
| 两种文案**必须可区分** | `duplicate_client_id` → `同一批内 clientId 重复（第 N 笔），本批未记`；`field` → `第 N 笔字段不合法，本批未记`。端侧**不得**把前者复用成「内容冲突」分支 |
| 检查顺序 | 同批 `clientId` 重复**早于** `batchId` 幂等预检（请求自相矛盾，不属于「重放」，落在语义 A 保护范围外） |
| 副作用 | 整批不记（事务回滚），**不写半批** |

**失败响应**

| 触发 | HTTP | code | `data` |
|---|---|---|---|
| 0 笔 / >5 笔 / `batchId` 非 uuid4 / 某笔字段非法 / 同批 `clientId` 重复 | **400** | 4000 | `{ failedIndexes: [...] }` 或 `null`（信封校验） |
| 金额越界兜底 | **400** | 4000 | `{ "reason": "amount_out_of_range" }` |
| 字段超长兜底 | **400** | 4000 | `{ "reason": "field_too_long" }` |
| 并发同批且回读**无法判定归属** | **409** | **4090** | `null`，message = `这批账目正在处理中，请稍后重试`（**可重试**） |
| 缺 token | 401 | 4010 | `null` |

> 409 只在「事务撞 1062/1213，且回读既不能按 `batchId` 也不能按 `clientId` 判全」时出现；任何分支都**不把**表名 / 索引名 / `clientId` / `Deadlock found…` 写进响应。

**批次幂等语义 A（`idempotentHit` 的核心语义，勿改）**

| 情形 | 行为 |
|---|---|
| 同 `userId + batchId` 重传，**无论 `entries` 内容与笔数是否变化** | 恒返回**首次那批**（`idempotentHit=true`，`ids`/`batchId` 为首次），**零新增行**、不报错、**服务端不比对内容** |
| 已提交 `batchId` 重放但带了非法字段 | **仍按幂等返回首批** —— 跳过范围只有「逐笔内容校验」；信封校验（0 笔 / >5 笔 / 非 uuid4 / 鉴权）与「同批 clientId 重复」**照旧拒收** |
| 新 `batchId` 且某笔非法 | 整批 400 + `failedIndexes` |
| 幂等命中时的**回显条数** | = **回读行数（首批 N1）**，**不按本次 `dto.entries.length`** 回显 |
| 一次落 2~5 笔 | 全部成功（行上 `batch_id` 只有**普通索引**，不会撞 1062 整批回滚 —— 见 `design.md` §4.2） |

---

### 4.5 `GET /api/ai/ledger/entries` —— 查列表

| 项 | 内容 |
|---|---|
| 提取自 | `ledger.controller.ts:275-285`；`dto/list-entries.query.dto.ts`；出参 `ledger.service.ts:258-296` |
| 鉴权 | Bearer |
| 归属 | 强制 `user_id = req.user.id` **且** `deleted_at IS NULL` |
| 成功 | `HTTP 200` + `code 0` |

**查询参数（全部可选）**

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `fromMs` | `int` | — | 起始时间（含），区间 `1e12 ~ 4.1e12` |
| `toMs` | `int` | — | 结束时间（含），同上 |
| `categoryCode` | 10 值枚举 | — | 按类目过滤 |
| `direction` | `'expense'\|'income'` | — | 按方向过滤 |
| `limit` | `int` | `20` | `1 ~ 100` |
| `offset` | `int` | `0` | `≥ 0` |

**成功响应 `data`**

```json
{ "items": [ /* 见下 */ ], "total": 37, "limit": 20, "offset": 0 }
```

`items[]` 的列白名单（`ledger.service.ts:277-285`，**显式 select**）：`id`、`userId`、`clientId`、`direction`、`amountCents`、`categoryCode`、`note`、`occurredAtMs`、`tzOffsetMin`、`source`、`parsePath`、`asrChannel`、`agentConfidence`、`clientTs`、`modelId`、`fallbackUsed`、`agentDefId`、`createdAt`。

🔴 **出参禁列**：`raw_text`、`deleted_at`、`batch_id`（`ledger-entry.entity.ts` `LEDGER_LIST_EXCLUDED_COLUMNS` + select 白名单双重保证）。列表接口带出 `raw_text` 属**不算做成**（R18 反例）。

**排序**：`occurred_at_ms DESC` **再** `id DESC` —— 同毫秒多笔必须有确定次序，否则 `LIMIT/OFFSET` 跨页拼接会重复或漏行。

**失败响应**：DTO 校验失败 → **400 / 4000**；缺 token → **401 / 4010**。

---

### 4.6 `GET /api/ai/ledger/summary` —— 汇总

| 项 | 内容 |
|---|---|
| 提取自 | `ledger.controller.ts:288-298`；`dto/ledger-summary.query.dto.ts`；出参 `ledger.service.ts:312-358` |
| 鉴权 | Bearer |
| 成功 | `HTTP 200` + `code 0` |

**查询参数**

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `fromMs` | `int` | **是** | — | 起始（含），区间 `1e12 ~ 4.1e12` |
| `toMs` | `int` | **是** | — | 结束（含）；**跨字段约束 `fromMs ≤ toMs`**，违反 → 400 |
| `groupBy` | `'category'\|'period'` | 否 | `'category'` | `period` 桶键为本地日 `YYYY-MM-DD` |
| `tzOffsetMin` | `int` | 否 | `480` | `-720 ~ 840` |

**成功响应 `data`**

```json
{
  "groupBy": "category",
  "fromMs": 1796535871000,
  "toMs": 1796622271000,
  "tzOffsetMin": 480,
  "totalCents": 128650,
  "count": 23,
  "buckets": [ { "key": "food", "amountCents": 43500, "count": 11 } ]
}
```

| 字段 | 说明 |
|---|---|
| `totalCents` | **各桶之和**（代码里由 `buckets.reduce` 得出，不是第二次 SQL 查询）⇒ 天然自洽 |
| `count` | 各桶 `count` 之和 = 明细条数 |
| `buckets[].key` | `groupBy=category` → 类目码；`groupBy=period` → `YYYY-MM-DD` |
| 空桶 | **不返回**（SQL `GROUP BY` 天然不产空桶；未出现的类目不补 0） |
| period 桶算法 | **纯数值换算**（epoch 秒 + `DATE_ADD` 偏移 → `DATE_FORMAT` 取日期），**禁用 `FROM_UNIXTIME`**（按会话时区渲染会二次叠加 +08:00，使 19:00 / 23:30 的账落到次日） |

**失败响应**：`fromMs`/`toMs` 缺失或 `fromMs > toMs` → **400 / 4000**；缺 token → **401 / 4010**。

---

## 5. 明确**不存在**的接口（防止被顺手补上）

| 方法 | 路径 | 现状 | 依据 |
|---|---|---|---|
| `PATCH` / `PUT` | `/api/ai/ledger/entries/:id` | **不存在** | `ledger.controller.ts` 全文只有 6 条 GET/POST；T7 决定不补 |
| `DELETE` | `/api/ai/ledger/entries/:id` | **不存在** | 同上 |
| 任何 | `/api/ai/ledger/batches*` 查询类 | **不存在** | `ledger_batches` **只写不读**：服务层只在事务内 insert 一行，幂等重放走 `findByBatchId`（查 `ledger_entries`），不查该表 |

> 🔴 落库后**无 in-app 纠错路径**是**已裁决的产品事实**，不是遗漏。补改删会撞三件事（summary 重算口径 / 「批次内容 = 首次提交」与单笔变更的冲突 / `deleted_at` 与两个索引的关系），三者**均未设计**。原型 S10「改这一笔」屏是**无后端接口的展示屏**，不可据此认为改删可用（见 `design.md` §3 S10 行）。

---

## 6. 码表 → 需求判据映射

| 需求 | 依赖的接口 | 关键契约点 |
|---|---|---|
| R03 解析失败不造假 | `POST /normalize` | 4 个 `reason`、`code 4000`、`data.reason` 机器可读 |
| R07 金额与文本矩阵 | `POST /normalize` | `0` 与 `null` 严格区分、`>1e8` 降级 `clarify` |
| R08 时间解析与不造未来 | `POST /normalize` | `clientTs` 区间、`occurredAtMs=null`（月级）、`future` |
| R09 单笔幂等 | `POST /entries` | `UNIQUE(user_id, client_id)`、`idempotentHit` |
| R10 批次幂等语义 A | `POST /entries/batch` | 恒返首批、不比对内容、回显按 N1 |
| R11 批量事务边界 | `POST /entries/batch` | 1..5、整批回滚、`failedIndexes`（0-based）、`4090` 可重试 |
| R12 金额零误差 | `GET /entries` + `GET /summary` | 全链路整数分；`totalCents` = 各桶之和 |
| R13 越权隔离 | 全部 | 归属只取 token、`forbidNonWhitelisted` 拒 `userId`、无 token 401 |
| R18 原文不泄露与字段上限 | `POST /entries`、`GET /entries` | 四字段上限同源常量、列表禁列 `raw_text` |

---

## 7. 与 `requirements.md` 的关系（避免两处真源）

| 内容 | 在哪 |
|---|---|
| 「做成什么」、EARS 判据、非目标、D 表（18 条口径） | `requirements.md` |
| 「怎么做」、单一状态机、数据模型、分期 | `design.md` |
| **接口形状 / 码表 / HTTP 分层**（本文） | `api-design.md` ← 唯一出处，`design.md` 只放链接 |

---

## 8. 指针（历史契约只给路径 + 一句话，**不复制正文**）

| 主题 | 路径 | 一句话 |
|---|---|---|
| normalize 接口契约 | `docs/development/reports/2026-12-07-记账M0-S4-normalize接口契约.md` | 路由 / 请求 DTO / `clientTs` 区间 / 码→HTTP 的 S4 出处 |
| 批量接口实施凭证 | `docs/development/reports/2026-12-09-L2批量接口与内置字典实施凭证.md` | `entries/batch` 与批次幂等的落地记录 |
| P1 修复实施规格 | `docs/development/reports/2026-12-09-P1修复实施规格-D2D3D4D5D9D10-rd-engineer.md` | 金额越界 / 字段超长 / 并发 409 的修复口径 |
| 码表实现 | `servers/ai-service/src/ledger/ledger-errors.ts` | 拒收码 → HTTP / 文案的唯一实现 |
| 全局信封行为 | `servers/ai-service/src/common/filters/unified-exception.filter.ts:57` | 「恒 200 + code」的机制出处 |
| `4040` vs `404` 实测 | `30-任务产物/2026-12-07-记账产品本地部署/124-线上端侧量级证据可取性勘察-rd-releaser.md` §3.8 | dev/prod 无 ledger 路由的一手证据 |

---

## 9. 变更日志

| 日期 | 变更 | 来源 |
|---|---|---|
| 2026-12-09 | 新建本文。6 条路由 + 信封 + 码表 + HTTP 分层 + `failedIndexes` / `idempotentHit` 语义；**手工提取**（生成器按 service 落点，不适用本 feature，见 §0.1）；显式记录「无 PATCH/PUT/DELETE」 | `ledger.controller.ts` / 5 份 DTO / `ledger-errors.ts` / `ledger.service.ts` / 两个异常过滤器 |
