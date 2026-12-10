# 需求 spec · scenario-desktop-packaging

> 状态：已实现 ｜ 2026-12-10
> 关联代码：`apps/scenario-desktop/scripts/package-mac.mjs` · `package.json`（`package:mac`）
> 下游文档：`apps/scenario-desktop/README.md`（§macOS 出包）

## 0. 一句话背景

用户要的是「双击就能用」的客户端，不是每次开终端跑 `electron-vite dev`。
出包必须零新依赖（仓库纪律：加依赖只手补 lockfile），且能在本机离线完成。

## 1. 目标与非目标

| 编号 | 目标（本次要做） |
|---|---|
| G1 | 一条命令产出可双击的 `ScenarioDesk.app` 与 `.dmg` |
| G2 | 只依赖 macOS 自带命令（ditto / plutil / codesign / hdiutil），不新增 devDependency |
| G3 | 打包版与 dev 版同一套安全基线（生产 CSP、真实 preload、真实主进程） |
| G4 | 修掉 launchd `ELECTRON_RUN_AS_NODE=1` 导致的双击秒退 |

| 编号 | 非目标（明确不做） |
|---|---|
| NG1 | 公证（notarization）、自动更新源、DMG 背景图 |
| NG2 | arm64/x64 双架构（先按本机 arch） |
| NG3 | Windows / Linux 出包 |

## 2. 已确认前提

| 编号 | 决策 | 日期 | 来源 |
|---|---|---|---|
| D1 | 不用 electron-builder（避免新增依赖与工具链下载） | 2026-12-10 | 仓库纪律 + 用户认可 |
| D2 | ad-hoc 签名（`codesign --force --deep --sign -`） | 2026-12-10 | 本机可用 |
| D3 | 正式分发（公证/更新）留 M2 | 2026-12-10 | 规划 |

## 3. 角色与场景

| 角色 | 场景 | 期望 |
|---|---|---|
| 作者 | 每天用 | 双击 Dock 里的应用直接起窗 |
| 作者 | 换机器 | 拷 dmg → 拖进 Applications → 可用（凭证从 llm.env 读） |

## 4. 术语表

| 术语 | 含义 |
|---|---|
| LSEnvironment | Info.plist 里应用级环境变量，优先于/覆盖 launchd 环境 |
| ad-hoc 签名 | 本地自签（`-`），不经开发者证书 |
| 打包版冒烟 | 直接跑 `.app/Contents/MacOS/Electron`，走生产 CSP |

## 5. 功能需求（FR）+ 验收判据（EARS）

| 编号 | 需求 | 验收判据（EARS） | 证据 |
|---|---|---|---|
| FR-1 | 出包 | 当执行 `node scripts/package-mac.mjs` 时，系统应产出 `.app` 与 `.dmg`，使得 Finder 能识别并启动。 | 实跑产出 259M app / 131M dmg |
| FR-2 | 零新依赖 | 当出包时，系统应只调用 macOS 自带命令，使得 `package.json` 的依赖不变。 | 提交 diff 无依赖变更 |
| FR-3 | 双击可起 | 当 launchd 环境带 `ELECTRON_RUN_AS_NODE=1` 时，双击应用仍应起窗，使得进程不会 250ms 内 `exit(0)`。 | 实测 launchd=1 + Finder 启动成功 |
| FR-4 | 生产基线 | 当运行打包版冒烟时，系统应通过 37 项且走生产 CSP，使得 dev/prod 行为一致。 | 打包版冒烟 37/37 |
| FR-5 | 应用身份 | 当打包完成时，Info.plist 应含 `ScenarioDesk` / 版本 / bundle id / 图标，使得 Dock 与 Finder 显示正确。 | plutil 读取 + 实拍 |

## 6. 边界与反例

| 编号 | 边界 / 反例 | 期望行为 |
|---|---|---|
| B1 | 缺少 `node_modules/zod` | 出包应失败并提示（主进程运行时需要），**不得**产出打不开的 app |
| B2 | 修改 Info.plist 后未重签 | 脚本应重签并 verify，**不得**App（已损坏） |
| B3 | 从被污染终端 `open` | 文档给 `env -u ELECTRON_RUN_AS_NODE open`，**不得**声称双击一定成功 |
| B4 | 未公证首次启动 | 文档说明右键打开，**不得**承诺无 Gatekeeper 提示 |

## 7. 非功能需求（NFR）

| 维度 | 要求 |
|---|---|
| 速度 | 冷构建 + 出包 < 2 分钟（本机实测约 40s 拷贝+签名） |
| 可重复 | 每次从 `out/` 重新出包，不累加旧文件（先清 dist） |
| 可审计 | 脚本可读、步骤可见、失败即退出非 0 |

## 8. 待确认项

| 编号 | 待确认 | 当前假设 |
|---|---|---|
| Q1 | 何时接公证/自动更新 | M2，需要开发者证书与更新源 |
| Q2 | 是否出 universal 包 | 暂不，按本机 arch |

## 变更日志

- 2026-12-10 追认出包能力为 spec，记录 LSEnvironment 修复与 ad-hoc 签名边界。
