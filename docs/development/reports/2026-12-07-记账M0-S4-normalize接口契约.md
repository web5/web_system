# 记账 M0 · S4 `normalize` 接口契约

> 2026-12-07 ｜ 性质：**S4 落码契约**（process-gate 流程凭证）
> 范围：`servers/ai-service/src/ledger/` 4 新建 + `app.module.ts` 1 改 + `ledger-normalize.ts` 码表追加
> 口径真源（只读、冻结）：`78` §0（文件面）/ §2.2（文件职责）/ §2.3（请求）/ §2.4（响应）/ §2.5（不落库）；`11` §0.1 **M11 / M20 / M43 / M56 / M72**；`11` §6（normalize 定义）

> 🔴 **版本边界（A3 回写后必读）**：本契约正文已按 **`src` 版（`HEAD 2aae09a5` + A3 改动）** 回写。
> **`dist` 尚未重建** —— `dist/ledger/dto/normalize-ledger.dto.js` 的 `mtime` 仍是 **`2026-12-07 17:45:00`**（md5 `ec123640…`），
> 编译产物里仍是 **`Min)(1`**（即 `@Min(1)`）与旧文案 **「clientTs 必须是合法 epoch ms（> 0）」**。
> ⇒ **重启前的线上行为不变**（10 位秒值仍静默落 1970、`clientTs=0` 仍按 `@Min(1)` 的旧文案 400）。**任何以运行态为证据的验收都看不到 A3**（`114` §2.3）。
> 回写依据：`109-A3-clientTs边界校验-rd-engineer.md` §2.1.1 / §7.5 / §7.5.1 + `114-109独立复核-clientTs量级-rd-tester.md`（一手日志时序）。

---

## 1. 文件面（`78` §0 第 2–7 项）

| 文件 | 动作 | 职责 |
|---|---|---|
| `src/ledger/ledger.module.ts` | 新建 | `@Module`，注册 controller + service；**无** TypeOrmModule（不落库）、**无** HttpModule（不调 LLM） |
| `src/ledger/ledger.controller.ts` | 新建 | `@Controller('ai/ledger')` + `@Post('normalize')` + `AuthGuard`；**C3 码→HTTP 映射**落在此 |
| `src/ledger/ledger.service.ts` | 新建 | 编排：解析 final 原文 → 两道校验 → 交纯函数；不落库、不调模型 |
| `src/ledger/dto/normalize-ledger.dto.ts` | 新建 | class-validator 请求 DTO + 已解析 payload DTO（值域层） |
| `src/app.module.ts` | 改 | +1 import、+1 数组项（`LedgerModule`） |
| `src/ledger/ledger-normalize.ts` | 改 | 仅 `LedgerNormalizeErrorCode` 追加第 3 码 `direction_missing`（见 §4） |

## 2. 路由（`11` M11 / M20）

`@Controller('ai/ledger')` + `@Post('normalize')` ⇒ **端侧 `/api/ai/ledger/normalize`**。

网关 `proxy.controller.ts:439-443` 已把 `/api/ai/*` 整体转发到 ai-service，**网关零改动**。写成 `/api/ledger` 会落网关 404 兜底。

## 3. 请求 DTO（`78` §2.3）

| 字段 | 校验 | 说明 |
|---|---|---|
| `agentJson` | `@IsString` + `@IsNotEmpty` | **必填**。agent `final` 的原文**字符串**（不是对象）；允许 ```json 围栏与前后杂字，服务端取首个 `{` 到末个 `}` |
| `clientTs` | `@IsInt` + **`@Min(LEDGER_CLIENT_TS_MIN_MS)` + `@Max(LEDGER_CLIENT_TS_MAX_MS)`**（`@Min(0)` 与 `@Min(1)` **均已删除**） | **必填**。端侧按下录音的 UTC epoch **毫秒**，是归一化里唯一的「现在」。**合法区间 `1e12 ~ 4.1e12`**（详见 §3-bis） |
| `rawText` | `@IsOptional` + `@IsString` | ⚠️ **偏离**：`78` §2.3 标为必填，此处放宽为可选。理由见 §6-① |
| `tzOffsetMin` | `@IsOptional` + `@IsInt` + `[-720,840]` | 默认 480（Asia/Shanghai）；放宽声明，避免端侧按 §2.3 之外的惯例传时被 `forbidNonWhitelisted` 打回 400 |

🔴 **DTO 必须是 class，不能是 interface**：`main.ts:29-35` 全局 `ValidationPipe({ whitelist:true, transform:true, forbidNonWhitelisted:true })`。
- `interface` 无运行时元数据 → 校验整段跳过（`asr.controller.ts:16-21` 即此情形）；
- `forbidNonWhitelisted:true` → DTO 未声明字段一律 400，故字段名必须与端侧逐字一致（`78` §2.2 N2）。

## 3-bis. 🔴 A3 回写：`clientTs` 量级区间（**文档与实现曾经相反，此处修正**）

> 回写原因（照实记）：本文件 §3 原写 **`@IsInt` + `@Min(0)`**，而 A3 实现已改为「13 位毫秒区间」⇒ **文档与代码相反**，会直接误导端侧联调（`114 §2.3-3` 判「成立」，`109` 已自报为产品项）。本节为**唯一权威口径**，§3 表格已同步。

**常量（`src/ledger/dto/normalize-ledger.dto.ts` 导出，端侧可引用同名值）**

| 常量 | 数值 | 含义 |
|---|---|---|
| `LEDGER_CLIENT_TS_MIN_MS` | **`1_000_000_000_000`（= `1e12`）** | 下界：`2001-09-09` 之后 |
| `LEDGER_CLIENT_TS_MAX_MS` | **`4_100_000_000_000`（= `4.1e12`）** | 上界：`2099-12-03` 之前 |

**DTO 校验形态**：`@IsInt` + `@Min(LEDGER_CLIENT_TS_MIN_MS)` + `@Max(LEDGER_CLIENT_TS_MAX_MS)`。
🔴 **`@Min(0)` 与 `@Min(1)` 两个旧下界均已删除**（`1e12 > 1 > 0`，旧的已被新下界**严格包含**；保留会在 400 信封里出现两条互相冗余的 min 文案，见 DTO `:111-112` 注释）。

**400 文案（逐字；🔴 **纯文本、不带 markdown** —— 端侧可能直接展示给用户）**

| 触发 | `message` 逐字 |
|---|---|
| `clientTs < 1e12`（含 `0`、负数、10 位秒值） | `clientTs 必须是毫秒级 UTC epoch（≥ 1e12，即 2001-09-09 之后）；10 位 Unix 秒值会被拒绝` |
| `clientTs > 4.1e12` | `clientTs 必须是毫秒级 UTC epoch（≤ 4.1e12，即 2099-12-03 之前）；数量级过大，疑似单位错误` |
| 非整数（`@IsInt`） | `clientTs 必须是整数（UTC epoch ms）` |

> ✅ **状态码是真值（此处曾写反，已订正）**：本 route 挂了**路由级** `@UseFilters(LedgerHttpStatusFilter)`（`ledger.controller.ts:107`），它把 `ValidationPipe` 抛的 `BadRequestException` 接管后 `res.status(status)` ⇒ **DTO 校验失败 = HTTP 真 `400` + `code 4000`**（`ledger.controller.ts:55-73`）。⇒ 端侧**可以**按 HTTP 状态判错；仍建议以 `code !== 0` 为准，原因是**同仓其它未挂该过滤器的服务**才会出现「200 + code」。

**`clientTs = 0` 的三段行为（`109 §2.1.1` 一手日志时序，`114` 复核）**

| 阶段 | 校验 | 真实行为 | 证据 |
|---|---|---|---|
| ① 原始（`@IsInt + @Min(0)`） | 放行 `0` | **接受** ⇒ HTTP **200**，`occurredAtMs` 落 **1970-01-01**，`warnings=[]`（**零信号**） | `web-ai-out.log:6315`（`1:47:10 PM`，pid 36727）与 `:6406`（`1:48:18 PM`）打出 `[LedgerService] normalize … clientTs=0` ⇒ service 被调用过 = DTO 放行过；`08-S5-盲测执行报告:106` E-07 实测 200 / 1970 |
| ② 现 `dist`（`@IsInt + @Min(1)`，`mtime 17:45:00`） | 拒 `0` | **400**，文案 **`clientTs 必须是合法 epoch ms（> 0）`**（旧文案） | `web-ai-out.log:7086`（`1:52:24 PM`，pid 44403）= pid 重建后新 dist 生效起 |
| ③ A3 `src`（本节口径） | 拒 `0` | **400**，文案改为上表 **「≥ 1e12 …」**（**纯文本**，含「毫秒级」） | `109 §7` spec 断言；**未 build ⇒ 线上仍是 ②** |

**边界值口径（端侧联调直接用这张表）**

| `clientTs` | 结果 | 说明 |
|---|---|---|
| `0` / 负数 | **拒（400）** | 见上表 |
| `1_780_000_000`（10 位秒值） | **拒（400）** | 这是本次边界**主要要拦**的形态：旧实现会当毫秒用 ⇒ 静默落 **1970-01-21T11:00:00Z** |
| `999_999_999_999`（12 位） | **拒（400）** | 低于下界 |
| **`1_000_000_000_000`** | **过（200）** | 恰好等于下界（`@Min` 含等号） |
| **`4_100_000_000_000`** | **过（200）** | 恰好等于上界（`@Max` 含等号） |
| `4_100_000_000_001` | **拒（400）** | 超过上界 |
| 非整数（如 `1.5`、`1e12 + 0.5`） | **拒（400）** | `@IsInt`。🔴 **注意 `1.5e12` 不是非整数** —— 它等于 `1_500_000_000_000`，`Number.isInteger ⇒ true` 且落在区间内 ⇒ **过（200）**（本条曾误写为「拒」，已按实测订正） |

> 🔴 **本契约只覆盖 HTTP 入口**：`normalizeLedger()` 纯函数层**无同量级护栏**（直调传 10 位秒值仍静默落 1970，`109 §7.5.1` 实测）⇒ 内部直调（定时补录 / 批量导入 / 修复脚本）**绕过 DTO**。
> 该缺口**已有立项卡**：`123-normalizeLedger入口护栏立项卡-rd-product.md`（落盘 `19:02`；**原拟编号 `122`，因 `122` 已由 pm2 回放单占用 ⇒ 让号 `123`**；缺口一手登记于 `109 §7.5.1`）。
> ⚠️ **时态纪律**：本条曾写作「见 `122` 号立项卡」而该号**当时并未落盘** —— 那是**时态错误（计划有、卡未落）**，已按实际落盘状态改为 `123` 全称。**凡引用编号，必须同时能指出该文件已存在于盘上；写「已立项」前先 `ls` 一次。**

## 4. 三道校验的分工（双层不是重复）

| 层 | 拦什么 | 结果 |
|---|---|---|
| **DTO / class-validator** | 请求体形状；`entries[].direction` **值域**（非 null 且非 `expense\|income`） | **HTTP 真 `400` + `code 4000`**（路由级 `LedgerHttpStatusFilter` 接管，见 §5） |
| **service 前置校验** | `intent=record` 且 `amount_cents=null` → `amount_missing`；`direction=null` → `direction_missing` | **HTTP 400**（显式 `res.status`） |
| **纯函数（S2）** | 越界降级、白名单回落、日期阶梯、`multi` 遇 null **整句降级 clarify** | `warnings` + 降级 |

为什么 `record+null` 要放在 service 而不是纯函数：M56 / M72 对 `record` 要求的是**拒收 4xx**，而纯函数对 null 走的是「兜底降级 clarify」（该降级语义对 `multi` 成立 —— M72：`multi` 遇方向不明**整句降级**）。两者是不同契约，混在一层会做错其中一个。

**新增第 3 码 `direction_missing`**：M72 明写「`record` ❌（与 `amount_cents: null` **同规则**）」，而 S2 码表只有 `amount_missing` / `agent_json_invalid`，无方向码。若不新增，`record+direction:null` 只能复用 `amount_missing`（语义撒谎）或降级（违反 M72）。故在 S4 定义，**需回写 `78` §2.4 码表**。

## 5. C3 · 码 → HTTP 状态（本单定义）

| 码 | 状态 | 依据 |
|---|---|---|
| `amount_missing` | **400** | `11` M56「服务端拒收整条（4xx）」 |
| `direction_missing` | **400** | `11` M72「与 amount_cents:null 同规则」 |
| `agent_json_invalid` | **400** | `11` §4 步骤 1（final 原文取不出 JSON = 客户端输入问题） |

> 🔴 **A3 不新增任何码**：`clientTs` 越界走 **DTO 层**（`class-validator`）⇒ 由路由级 `LedgerHttpStatusFilter` 返回 **HTTP 真 `400` + `code 4000`**（与上表三码同状态、不同码值；依据见 `§5` 的「**本路由不存在该不一致（路由级 filter 条）**」，**不再指向旧的「已知不一致」条**），**不产生第四码**。上表三码不变。

🔴 **为什么不用 `throw new BadRequestException`**：若**不挂路由级过滤器**，全局 `UnifiedExceptionFilter`（`common/filters/unified-exception.filter.ts:59`）会把**任何**异常都写成 `response.status(HttpStatus.OK)` —— 抛异常只能得到 **HTTP 200 + code 4000**，满足不了 M56 的「必须 4xx」。故 controller 显式 `res.status(400)` 后返回统一体 `{ code, message, data }`。

> 🔴 **本句的适用范围（防误读，已订正）**：这句**只解释 M56 三码为何要显式 `res.status(400)`**，**不能**反推「DTO 校验层也走 200」—— DTO 层由**路由级** `LedgerHttpStatusFilter`（`:107`）接管，写的是**真状态码**。误读来源就是这一句被当成「本路由所有异常都 200」的通用结论。

🔴 **不发 5xx**：以上三码都是「输入不合契约」；5xx 只留给真正的未捕获异常（仍由全局过滤器兜）。

✅ **本路由不存在该不一致（此处曾写反，已订正）**：`LedgerController` 挂了**路由级** `@UseFilters(LedgerHttpStatusFilter)`（`ledger.controller.ts:107`），该过滤器的**存在理由**就是修掉这个问题 —— 它自己的类注释（`ledger.controller.ts:37-46`）逐字写着「全局 `UnifiedExceptionFilter` 把所有异常都写成 HTTP 200 + code，于是『DTO 校验失败』『缺 token』『方法不允许』在本 route 上都会变成 200，与 `11` M56 的『必须 4xx』以及本单 S4 判据（401 / 405）冲突」。⇒ 在本 route 上：**DTO 校验失败 / 缺 token / 405 都是真状态码 + `code` 4000/4010/4050**（`ledger.controller.ts:55-73`；`05-S4-S5:107`/`:276`；`10-S5:166` E-07 实测 `HTTP 400`）。
> ⚠️ **「HTTP 200 + code」只发生在未挂该过滤器的其它服务**（全局过滤器仍在，归属别的单）。端侧仍建议以 `code !== 0` 为准 —— 但理由是**跨服务一致性**，不是本 route 状态码不可信。
> 🔴 **第二条不依赖任何外部文档的一手证据（运行态，非代码推断）**：`~/.pm2/logs/web-ai-out.log` 约 `:6309` 打出
> `WARN [LedgerHttpStatusFilter] normalize 链路异常 → HTTP 400 / code 4000：agentJson 必须是 agent final 字符串，或已解析的 payload 对象…`
> —— 这条文案正是 `@Validate(IsAgentJsonPayload)` 的 `message` ⇒ **DTO 校验失败确由路由级 filter 处理并报 `400`**。
>
> **⇒ 后来人自查这两条即可，无需外部单据**：① 同文件类注释（`ledger.controller.ts:37-46`）自述「本 route 上 DTO 校验失败会变 200 与 M56 冲突 ⇒ 需本过滤器，只是 HTTP 状态改成真值」；② 上面这条运行日志。

## 6. 两处偏离（需你裁决/知晓）

① **`rawText` 由「必填」放宽为「可选」**。`78` §2.3 标必填（用于 §4 步骤 4 量级交叉核对）。放宽理由：`forbidNonWhitelisted:true` 下若声明必填，**不含原文的调用会被 400 打回**（S5 联调请求即此形态），而缺原文只该降级影响 `magnitude_mismatch` 告警，不该整条拒收。端侧仍**应**按 `78` §2.3 传。
② **`entries[].direction` 不设「一律必填」**。M43 允许 `clarify` 下 `direction:null`（且要求保留真实金额），M72 又允许 `multi` 走降级 —— 一律必填会把这**两个合法形态**打成 400，与 `78` §2.4 的两条示例直接冲突。故改为「值域必填（非 null 时必须枚举）+ intent 级语义在 service 拦」，既满足「DTO 层仍要拦」，也不误伤 clarify/multi。

## 7. 自验判据（`78` §7 / 交接文档 §5 S4）

| # | 判据 | 结果 |
|---|---|---|
| V1 | `npx tsc --noEmit -p tsconfig.json` | **exit 0** |
| V2 | `npx eslint src/ledger src/agent-def` | **0 error**（5 既有 warning） |
| V3 | `npx jest src/ledger` | **57 passed** |
| V4 | `GET /api/ai/ledger/normalize` 带 token | 非 404 即路由通（见产物 A-§7） |
| V5 | 正常一笔 → 200 + `amountCents=3500` + `occurredAtMs` 在今天 | 见产物 C-§2 |
| V6 | `record` + `amount_cents:null` → **4xx** | 见产物 C-§3 |
