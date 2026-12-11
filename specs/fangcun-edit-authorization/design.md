# 设计方案 · fangcun-edit-authorization

> 状态：已评审确认 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)（需求与验收判据的单一事实源，本文件不复述）

## 0. 结论先行

授权存**独立 JSON 文件** `~/.fangcun/grants.json`（不进索引库），主进程内存里维护一份前缀索引用于 O(depth) 校验；IPC 只有四个动词 `grant:check / grant:save / grant:revoke / grant:list`。**校验的唯一入口是主进程**，渲染层拿到的只是展示态。

为什么不放 SQLite：授权是安全配置，要**人可读、可 diff、可备份**，且不该随索引库迁移/重建而丢失。

## 1. 方案对比

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 独立 JSON + 内存前缀索引 | 量小、可读、原子写 | 需自己做并发与损坏兜底 | **选** |
| B SQLite 表 | 与索引同库同事务 | 索引库重建/迁移会连带授权；不可读 | 不选 |
| C 复用 `writeRoots` 配置 | 零新代码 | 无法表达文件级/时长/级别 | 不选 |

## 2. 数据与接口

```json
// ~/.fangcun/grants.json  (600)
{
  "version": 1,
  "grants": [
    { "id": "g_01JQ…", "scope": "file", "path": "/Users/x/研报/a.pdf",
      "level": "edit", "expiresAt": "2026-12-11T23:59:59+08:00",
      "createdAt": "2026-12-11T16:10:00+08:00", "source": "space-browser" },
    { "id": "g_01JR…", "scope": "dir", "path": "/Users/x/研报",
      "level": "ai-write", "expiresAt": null, "createdAt": "…", "source": "settings" }
  ]
}
```

```ts
handle('grant:check', { path, level: 'edit'|'ai-write' }) -> { ok: boolean; reason?: string; expiresAt?: string }
handle('grant:save',  { path, level, scope, duration: 'session'|'today'|'always' }) -> { ok, id }
handle('grant:revoke',{ id }) -> { ok: true }
handle('grant:list', () -> { grants: Grant[] })
```

**校验顺序（全部通过才放行）**：
`normalizePath` → `realpath`（防软链）→ 敏感清单 → `writeRoots` 白名单 → grants 前缀匹配（取最长前缀）→ 级别够不够。

## 3. 关键流程

1. 启动：读 `grants.json` → 丢弃过期 → 建前缀索引（按路径段排序，最长匹配优先）。
2. UI 打开文件：`grant:check(path,'edit')` 决定锁图标与可编辑态（仅展示）。
3. 用户点「修改授权」：选择器（级别/范围/时长）→ `grant:save` → 立即广播 `grants:changed` → 各视图重查。
4. 保存/AI 写入：主进程**再查一遍**（FR-6），不过 → `ok:false` + `code:'E_NO_GRANT'` + 审计 `deny`。
5. 到期：`session` 在 `before-quit` 清；`today` 在跨本地日首次校验时清；`always` 常驻。

## 4. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P1 | grants.ts + check/save/revoke/list + 默认值 + 审计 | 外部文档默认拒绝写、授权后可写 |
| P2 | 授权卡 UI（三范围 × 三时长）+ 授权管理列表 | 可撤销、到期回收可测 |
| P3 | 目录继承 + realpath 防逃逸 + 损坏兜底 | 越界/损坏用例全绿 |

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | 默认：外部只读、空间内可编辑、AI 全禁 | 单测：三组路径 × 三级 |
| V2 | 授予后立即可写、撤销后立即拒绝 | 单测：save→check→revoke→check |
| V3 | 到期回收（注入时钟） | 单测：假时钟跨日/关窗 |
| V4 | 软链逃逸拒绝 | 单测：tmp 软链指向白名单外 |
| V5 | 损坏文件 → 最严默认 | 单测：写坏 JSON → 启动不崩、仅 L1 |
| V6 | 审计三条记录 | 单测：审计文件含 grant/revoke/deny |

## 6. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 授权过宽（整空间 always + ai-write） | 用户图省事 | 授予时明示范围与风险；启动提示永久授权条数 |
| 校验绕过 | 新 IPC 忘了复核 | 复用统一 `assertWritable()`，禁止各 IPC 自己判 |
| 前缀匹配误伤（`/a/bc` 匹配 `/a/b`） | 路径未按段比较 | 比较时按 `sep` 分段，禁止字符串 `startsWith` 短配 |
| 与索引 watcher 冲突 | 授权后写文件触发重建 | 正常行为，无需处理（增量索引只处理变化） |
