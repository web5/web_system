# 需求 spec · fangcun-account

> 状态：实施中 ｜ 2026-12-11（后台版）
> 关联代码：`apps/scenario-desktop/src/main/auth.ts` · `App.vue`
> 下游文档：[`design.md`](./design.md)

## 0. 一句话背景

桌面端登录接 **web_system auth**（`/api/auth/register|login`），token 用 Electron safeStorage
加密落盘；后台不可用直接报错，不回退本机账号（用户 2026-12-11 拍板）。
默认走 `https://local.kedouai.com/api`（Chromium `net.fetch`，信任本机证书/代理）；
`FANGCUN_AUTH_BASE` 可覆盖；gateway `127.0.0.1:6000` 作为备选走 node:http。

## 1. 目标

| 编号 | 目标 |
|---|---|
| G1 | 调后台 `/api/auth/register|login` 完成注册/登录 |
| G2 | access/refresh token 用 safeStorage 加密存 `auth-session.json`（0600），不落明文 |
| G3 | 登录态跨重启保留（解密会话文件）；退出即清除 |
| G4 | 后台不可用直接报错，不静默回退本机账号 |

## 2. 非目标

- 不做服务端账号、找回密码、多设备同步；
- 不做多账号切换；
- 不接入现有 web_system auth（后续替换）。

## 3. 功能需求（FR）+ 验收判据（EARS）

| 编号 | 需求 | 验收判据（EARS） |
|---|---|---|
| FR-1 | 注册 | 当用户填用户名/密码时，系统应调用后台 `/auth/register`，成功则保存 token 并登录。 |
| FR-2 | 登录 | 当用户名/密码正确时登录成功；401 统一「用户名或密码错误」。 |
| FR-3 | 会话 | 登录成功后 token 加密落盘；重启解密复用；退出清除。 |
| FR-4 | 退出 | 退出后回未登录，记忆/设置仍可用。 |
| FR-5 | 展示 | 左下角头像取用户名首字；菜单在登录前后不同。 |
| FR-6 | 后台错误 | 后台不可达/超时/非 2xx 时明确报错，不写会话。 |

## 4. 边界

| B1 | 空/超长用户名 | 拒绝 |
| B2 | 密码过短 | 拒绝（≥6） |
| B3 | 文件损坏 | 视为未注册，引导重新注册（不崩溃） |

## 变更日志

- 2026-12-11 建立 spec（本机用户名密码登录）。
- 2026-12-11 初版：本机 scrypt 单账号。
- 2026-12-11 改为**后台版**（用户拍板）：
  - `account.ts` 调 `/api/auth/{login,register}`；默认域名 `https://local.kedouai.com/api`
    （`net.fetch` 走 Chromium 信任链；Node https 会报自签证书），gateway 6000 走 node:http；
  - token 用 `safeStorage` 加密存 `~/.fangcun/auth-session.json`（0600），重启可恢复；
  - 401 统一文案；网络错误「无法连接账号服务」；不回退本机；
  - 单测 5（成功/401/注册/网络失败/加密会话）。
