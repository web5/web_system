# 记账 M0 · S4 `normalize` 接口契约

> 2026-12-07 ｜ 性质：**S4 落码契约**（process-gate 流程凭证）
> 范围：`servers/ai-service/src/ledger/` 4 新建 + `app.module.ts` 1 改 + `ledger-normalize.ts` 码表追加
> 口径真源（只读、冻结）：`78` §0（文件面）/ §2.2（文件职责）/ §2.3（请求）/ §2.4（响应）/ §2.5（不落库）；`11` §0.1 **M11 / M20 / M43 / M56 / M72**；`11` §6（normalize 定义）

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
| `clientTs` | `@IsInt` + `@Min(0)` | **必填**。端侧按下录音的 UTC epoch ms，是归一化里唯一的「现在」 |
| `rawText` | `@IsOptional` + `@IsString` | ⚠️ **偏离**：`78` §2.3 标为必填，此处放宽为可选。理由见 §6-① |
| `tzOffsetMin` | `@IsOptional` + `@IsInt` + `[-720,840]` | 默认 480（Asia/Shanghai）；放宽声明，避免端侧按 §2.3 之外的惯例传时被 `forbidNonWhitelisted` 打回 400 |

🔴 **DTO 必须是 class，不能是 interface**：`main.ts:29-35` 全局 `ValidationPipe({ whitelist:true, transform:true, forbidNonWhitelisted:true })`。
- `interface` 无运行时元数据 → 校验整段跳过（`asr.controller.ts:16-21` 即此情形）；
- `forbidNonWhitelisted:true` → DTO 未声明字段一律 400，故字段名必须与端侧逐字一致（`78` §2.2 N2）。

## 4. 三道校验的分工（双层不是重复）

| 层 | 拦什么 | 结果 |
|---|---|---|
| **DTO / class-validator** | 请求体形状；`entries[].direction` **值域**（非 null 且非 `expense\|income`） | 400（经全局过滤器 → HTTP 200 + code 4000，见 §5） |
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

🔴 **为什么不用 `throw new BadRequestException`**：全局 `UnifiedExceptionFilter`（`common/filters/unified-exception.filter.ts:59`）把**任何**异常都写成 `response.status(HttpStatus.OK)` —— 抛异常只能得到 **HTTP 200 + code 4000**，满足不了 M56 的「必须 4xx」。故 controller 显式 `res.status(400)` 后返回统一体 `{ code, message, data }`。

🔴 **不发 5xx**：以上三码都是「输入不合契约」；5xx 只留给真正的未捕获异常（仍由全局过滤器兜）。

⚠️ **已知不一致（照实记）**：**DTO 层**（`ValidationPipe`）的 400 会被全局过滤器改写成 **HTTP 200 + code 4000**；只有**上面三码**走真 4xx。端侧若按 HTTP 状态判错，会漏掉 DTO 类错误 —— 建议端侧以 `code !== 0` 为准（这也是本仓既有惯例）。改全局过滤器影响所有服务，不在本单范围。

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
