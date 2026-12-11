# 设计方案 · fangcun-account

> 状态：实施中 ｜ 2026-12-11（后台版）
> 上游：[`requirements.md`](./requirements.md)

## 0. 结论先行

`account.ts` POST 后台 `/api/auth/login|register`（默认域名 `https://local.kedouai.com/api`（net.fetch）；gateway 6000 用 node:http；`FANGCUN_AUTH_BASE` 可覆盖）；成功后 `safeStorage.encryptString` 把
`{username,userId,accessToken,refreshToken}` 加密写 `~/.fangcun/auth-session.json`（0600）；
启动读文件解密即视为已登录。后台不可用直接报错。

## 1. 接口

```ts
authStatus(): { loggedIn: boolean; username?: string; hasAccount: boolean }
register(username, password): { ok, username? , error? }
login(username, password): { ok, username?, error? }
logout(): void
```

## 2. 流程

1. 启动 `auth:status` → 渲染层决定菜单；
2. 注册/登录成功 → 主进程记 currentUser → 返回用户名；
3. 左下头像/菜单更新；
4. 退出 → 清 currentUser。

## 3. 风险

| 风险 | 处置 |
|---|---|
| 本地账号被绕过 | 这是本机单用户产品；不提供敏感操作网关 |
| 密码文件泄露 | 0600 + scrypt + salt；不写日志 |
| 忘记密码 | 本期无找回；删 auth.json 可重置（文档注明） |
