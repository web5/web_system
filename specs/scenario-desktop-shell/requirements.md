# 需求 spec · scenario-desktop-shell

> 状态：已实现 ｜ 2026-12-10
> 关联代码：`apps/scenario-desktop/src/main/{index,aiBridge,config,audit}.ts` · `src/main/{ipc,safety,indexer}/` · `src/preload/index.ts`
> 下游文档：`apps/scenario-desktop/README.md`（命令、坑、已通清单）

## 0. 一句话背景

桌面端的一切都建在这个壳上：三进程边界、安全基线（sandbox / CSP / IPC 守卫 / 写白名单）、
本地索引与模型通道。壳破了，后面的写作链与数据工具都没有意义。

## 1. 目标与非目标

| 编号 | 目标（本次要做） |
|---|---|
| G1 | main / preload / renderer 三进程，渲染层无 Node 能力，只经 contextBridge 白名单调用 |
| G2 | 默认 `sandbox:true`，导航守卫拦截一切非本应用文档，权限默认全拒 |
| G3 | IPC 唯一入口：来源校验 + zod `.strict()` + 审计；写路径走白名单（防软链逃逸） |
| G4 | 本地索引：`node:sqlite` FTS5 + 中文 bigram + 引用坐标 `path#L5-L7` |
| G5 | 模型通道双实现：OpenAI 兼容（fetch）与 gateway（`node:http`，绕开 6000 blocked port） |

| 编号 | 非目标（明确不做） |
|---|---|
| NG1 | 多窗口 / 多标签（V1 单窗口） |
| NG2 | 自动更新 / 公证（见 packaging spec，M2） |
| NG3 | 后台常驻托盘、系统级快捷键 |

## 2. 已确认前提

| 编号 | 决策 | 日期 | 来源 |
|---|---|---|---|
| D1 | 索引内核用 Electron 内置 `node:sqlite`，不引 better-sqlite3 | 2026-12-10 | 用户决策 |
| D2 | gateway 端口 6000 在 WHATWG blocked-ports 里，必须走 `node:http` | 2026-12-10 | 实测 |
| D3 | 凭证只进进程环境 / 本机文件，不入库、不贴回答 | 2026-12-10 | 安全基线 |

## 3. 角色与场景

| 角色 | 场景 | 期望 |
|---|---|---|
| 作者 | 双击打开客户端 | 秒开、不白屏、dev 与打包后行为一致 |
| 审计者（未来的自己） | 查「谁动了文件」 | `~/.scenariodesk/audit/audit.jsonl` 有机器可读流水 |

## 4. 术语表

| 术语 | 含义 |
|---|---|
| F2 / F4 / F5 | 安全基线编号：CSP / IPC 校验 / 写白名单 |
| senderFrame | IPC 来源校验：只接受本应用 renderer 文档 |
| 引用坐标 | `绝对路径#L起始-L结束`，用于回读与引用回填 |

## 5. 功能需求（FR）+ 验收判据（EARS）

| 编号 | 需求 | 验收判据（EARS） | 证据 |
|---|---|---|---|
| FR-1 | 三进程 + contextBridge | 当应用启动时，系统应暴露具名 `desktopAPI` 方法组且不暴露 `require`，使得渲染层无法直接触达 Node。 | 单测 `ipcPolicy.test.ts`；冒烟「preload 桥接」 |
| FR-2 | 沙箱与导航守卫 | 当窗口加载非本应用 URL 时，系统应阻止导航并写审计，使得 `app:status.sandboxed === true` 且外链打不开。 | 冒烟「窗口实际 sandbox + 模型通道」「CSP 策略生效」 |
| FR-3 | CSP | 当以 dev / prod 分别构建时，系统应注入不含 `unsafe-eval` / `unsafe-inline`（script）的 CSP meta，使得 `eval` 与内联脚本都被拦。 | 冒烟两条 CSP 断言 |
| FR-4 | IPC 守卫 | 当 IPC 参数非法或多传字段时，系统应返回 `invalid_params` 并写审计，使得契约漂移在第一次调用就暴露。 | 单测 10 条；冒烟「IPC 参数校验」×2 |
| FR-5 | 写白名单 | 当写入路径越出 `writeRoots` 或命中敏感清单时，系统应返回 `path_denied` / `sensitive_path`，使得磁盘上不出现越界文件。 | 单测 9 条；冒烟 F5 ×3 |
| FR-6 | 本地索引 | 当用户执行 `/index <目录>` 时，系统应写入 FTS5 并返回可回读的引用坐标，使得 `/search` 的中文两字词能命中且行号准确。 | 单测 35 条；冒烟「本地索引建库」「中文 2 字词检索」 |
| FR-7 | 模型通道 | 当通道为 gateway 时，系统应使用 `node:http` 发 SSE 而不用 fetch，使得 `localhost:6000` 不被 blocked-ports 拒绝。 | 单测 `gatewayTransport.test.ts` 4 条；gateway 冒烟 50/50 记录 |

## 6. 边界与反例

| 编号 | 边界 / 反例 | 期望行为 |
|---|---|---|
| B1 | renderer 被注入脚本后调 IPC | 系统应拒绝非法 sender 并审计，**不得**信任渲染层传入的路径/参数 |
| B2 | `artifacts/link/x.md` 目录是软链 | 系统应 realpath 后拒绝，**不得**顺着链接写到根外 |
| B3 | 索引目录被删除后重扫 | 系统应报「目录不存在」，**不得**假装成功或保留指向空气的引用 |
| B4 | gateway 返回非 JSON / 断流 | 系统应发 error 帧并结束回合，**不得**无限等待 |

## 7. 非功能需求（NFR）

| 维度 | 要求 |
|---|---|
| 安全 | 渲染层零 Node；权限请求默认拒绝；CSP 两套（dev 放开 HMR，prod 收紧） |
| 性能 | 索引 1 万文件（约 20MB）首建 < 10s（本机 SSD，实测 1 目录 5ms 级） |
| 可维护 | 纯 TS 内核不 import electron；主进程只经 `ipc/guard` 注册通道 |

## 8. 待确认项

| 编号 | 待确认 | 当前假设 |
|---|---|---|
| Q1 | FTS5 增量（`fs.watch`）何时做 | M1 索引增强时做，先靠 `/index` 对账 |
| Q2 | 审计哈希链（D4） | M1 再做，当前只保证 seq 单调 + append-only |

## 变更日志

- 2026-12-10 追认 S1 已实现能力为 spec；证据取自单测与冒烟断言名。
