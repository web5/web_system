# 需求 spec · scenario-desktop-credentials

> 状态：已实现 ｜ 2026-12-10
> 关联代码：`apps/scenario-desktop/src/main/{config,usage,usageStore,aiBridge}.ts` · `src/main/index.ts`（settings/usage IPC）· `App.vue`（设置抽屉）
> 下游文档：`apps/scenario-desktop/README.md`（§设置与体验额度）

## 0. 一句话背景

安装版没有 shell 环境变量，用户也不该为了用一次模型去手改 JSON。凭证要**两条路**：
先用平台统一体验账号（本机计量额度），额度用完或想用自己的账户时，在设置页切到自己的 Key。

## 1. 目标与非目标

| 编号 | 目标（本次要做） |
|---|---|
| G1 | 凭证优先级：进程环境 > `~/env_config/llm.env` > `~/.scenariodesk/config.json` |
| G2 | 两种模式：`platform`（平台体验，默认）/ `own`（自己的 Key），设置页可切 |
| G3 | 本机 token 计量：`usage.json` 累计 prompt/completion/calls；无 usage 时按字符估算并标注 |
| G4 | 体验额度：platform 模式超限拒绝并引导；own 模式不设限 |
| G5 | token 永不出主进程：`settings:get` 只回 `hasToken`，UI 不回显值 |

| 编号 | 非目标（明确不做） |
|---|---|
| NG1 | Keychain / 系统钥匙串（F6，后续） |
| NG2 | 真实计费后端、账单、发票 |
| NG3 | 账号注册/登录体系（own 模式就是 BYO Key） |

## 2. 已确认前提

| 编号 | 决策 | 日期 | 来源 |
|---|---|---|---|
| D1 | 不自动进 Keychain，让用户自己选模式 | 2026-12-10 | 用户 A1 |
| D2 | 前期只做平台统一体验账号 + 最简单的 token 计费 | 2026-12-10 | 用户 A1 |
| D3 | 设置页只做 MVP 四块（凭证/额度/索引目录/路径） | 2026-12-10 | 用户 A2 |
| D4 | own 的 Key 存本机 `config.json`，权限 600，明文并提示 | 2026-12-10 | 实现取舍 |

## 3. 角色与场景

| 角色 | 场景 | 期望 |
|---|---|---|
| 新用户 | 刚装好、什么都没配 | 双击就能用（平台体验），不用先找 Key |
| 重度用户 | 平台额度不够 | 设置里换自己的 Key，下一回合生效 |

## 4. 术语表

| 术语 | 含义 |
|---|---|
| platform / own | 平台统一体验账号 / 用户自己的 Token 账户 |
| 体验额度 | 本机计量的 token 上限（默认 20 万），不是账单余额 |
| estimated | 端点没给 usage 时按字符估算的用量标记 |

## 5. 功能需求（FR）+ 验收判据（EARS）

| 编号 | 需求 | 验收判据（EARS） | 证据 |
|---|---|---|---|
| FR-1 | 凭证发现 | 当进程环境没有 token 且 config 没有 token 时，系统应读取 `~/env_config/llm.env` 的 `TOKENHUB_API_KEY`，使得安装版双击即可用。 | 单测 `config.test.ts` 8 条；安装版冒烟 37/37（token=llm-env） |
| FR-2 | 自己 Key 隔离 | 当模式为 `own` 时，系统应只使用 config 里的 token，使得平台凭证不会被混用。 | 单测 resolveChannel own 分支 |
| FR-3 | 设置页脱敏 | 当渲染层调用 `settings:get` 时，系统应只返回 `hasToken` 与来源，使得响应里不含 token 明文。 | 单测 publicSettings；冒烟「设置页：读取成功且不泄露 token 值」 |
| FR-4 | 额度闸门 | 当 platform 模式累计用量 ≥ 额度时，系统应拒绝发起模型请求并提示去设置开通自己的账户，使得不会继续消耗。 | 单测 `usage` 6 条；冒烟「用量计量：剩余 = 额度 - 已用」 |
| FR-5 | 计量落盘 | 当一次模型回合结束（有或没有服务端 usage）时，系统应累计到 `usage.json`（权限 600），使得重启后累计不丢。 | 真模型回合后账本落盘（calls=7） |
| FR-6 | 估算标注 | 当端点未返回 usage 时，系统应按字符估算并在界面标「（估算）」，使得用户知道数字来源。 | 真模型冒烟 usage `estimated:true` |
| FR-7 | 设置持久化 | 当用户保存设置时，系统应写 `config.json`（600）且只合并白名单字段，使得 `writeRoots` 等安全边界不可被改。 | 单测 saveConfig（权限 600）；冒烟设置抽屉 |

## 6. 边界与反例

| 编号 | 边界 / 反例 | 期望行为 |
|---|---|---|
| B1 | 三处都没有 token | 系统应报「已查三处」的可操作错误，**不得**静默失败 |
| B2 | 用户清空 Key | 系统应删除 config 里的 token 并回落平台模式/报未配置，**不得**保留旧值 |
| B3 | 额度刚好用满 | 系统应拒绝下一次请求，**不得**先发出去再报错 |
| B4 | usage 写入失败 | 系统应在内存里继续计并下次补写，**不得**阻断对话 |
| B5 | 设置页传多余字段 | 系统应返回 `invalid_params`，**不得**悄悄忽略 |

## 7. 非功能需求（NFR）

| 维度 | 要求 |
|---|---|
| 安全 | token 不进渲染层、不进日志、不进审计 detail；文件权限 600 |
| 可解释 | 状态栏显示 token 来源（env / llm.env / config），不显示值 |
| 兼容 | 无 config.json 也能起窗；旧配置字段不被破坏 |

## 8. 待确认项

| 编号 | 待确认 | 当前假设 |
|---|---|---|
| Q1 | 体验额度默认值 | 20 万 tokens，可改 |
| Q2 | own 模式是否支持 gateway + JWT | 暂不支持 |

## 变更日志

- 2026-12-10 建立 spec（凭证模式 + 计量 + 设置页），追认已实现行为。
