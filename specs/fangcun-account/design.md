# 设计方案 · fangcun-account

> 状态：实施中 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)

## 0. 结论先行

`~/.fangcun/auth.json` 存 `{username, salt, hash, createdAt}`；scrypt 派生 64 字节，
`timingSafeEqual` 比较；主进程持有 `currentUser` 内存会话；IPC 只回用户名。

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
