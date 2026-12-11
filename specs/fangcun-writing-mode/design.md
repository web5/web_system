# 设计方案 · fangcun-writing-mode

> 状态：已评审确认 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)（需求与验收判据的单一事实源，本文件不复述）

## 0. 结论先行

**不改 diff 内核，只改承载方式**：沿用 `artifactPatch` 的 `[{find, replace}]` 与 `artifactEdit` 的应用/撤销，新增「刻度」这一层视图，把"整篇 diff 卡"拆成"逐处刻度"。版本复用 `drafts` 目录（`vN.md` + manifest），从"另存新稿"升级为"每次保存都成版本"。

## 1. 方案对比：AI 改动怎么呈现

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 逐处刻度 + 行内 diff | 右栏 marker + 点击定位 | 需要位置映射与失配处理 | **选**：符合"最小惊讶"，用户能挑着要 |
| B 整篇并排对比 | 左右两个编辑器 | 改动小也像重写，心理成本高 | 仅作大改降级 |
| C 直接改 + 撤销 | 无确认 | 违背 D-53..60（留痕/可回滚） | 不选 |

## 2. 数据与接口

```ts
// 渲染层状态（不进主进程）
interface PendingEdit {
  id: string;
  find: string; replace: string;
  anchor: { paraIndex: number; offsetRatio: number };  // 定位：段落序号 + 段内比例
  status: 'pending' | 'accepted' | 'rejected' | 'stale';
}

// 复用现有 IPC
handle('doc:bundleDraftList' | 'doc:bundleDraftNew', …)     // 现有 drafts
handle('ai:run', { instruction, docSnapshot, selection, bundledId })  // 现有
// 新增
handle('version:save', { bundleId, docJson, source: 'manual'|'ai'|'restore', summary }) -> { version }
handle('version:list', { bundleId }) -> { versions: Array<{ v, at, source, summary, path }> }
handle('version:restore', { bundleId, v }) -> { ok, docJson }
```

刻度位置**不按像素存**，存 `{paraIndex, offsetRatio}`，渲染时再算像素，窗口缩放/字体变化都不会错位。

## 3. 关键流程

1. 进入写作 → 打开当前稿（无则新建）→ 左栏树（复用 `workspace:tree`）→ 底部 AI 框。
2. 发送指令 → `ai:run`（带 `docSnapshot` + `selection`）→ 模型返回 `artifact_propose` edits。
3. 渲染刻度：对每个 `find` 在 docJson 里定位 → 得 `paraIndex/offsetRatio` → 计算 `top`；同段合并为 `×N`。
4. 点刻度 → 行内高亮（TipTap decoration）+ 浮动条「接受 / 拒绝」。
5. 接受 → `artifactPatch.apply`（内存）→ 刻度变绿；拒绝 → 灰。
6. 保存 → 有未决先弹三选一 → `version:save`（原子写 + manifest + `.bak`）。
7. 回滚 → `version:restore` → 编辑器换内容 → 再保存生成新版本（`source: 'restore'`）。

## 4. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P1 | 三栏骨架 + 左栏 + 编辑器 + 底部 AI 框（只出整篇 diff 卡，先不拆刻度） | 能写、能存、AI 能改（整篇确认） |
| P2 | 刻度（定位 + 点击 + 逐处接受/拒绝 + 同段合并） | 40 处内定位误差 <8px |
| P3 | 保存确认三选一 + 版本列表/回滚 + 大改降级 | 回滚后可继续编辑并生成新版本 |

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | 三栏同屏、左栏可新建/打开 | 冒烟：断言三栏存在 + 新建文件成功 |
| V2 | AI 只出刻度不改正文 | 冒烟：改稿后正文 hash 不变，刻度数 = edits 数 |
| V3 | 逐处接受后只变该处 | 单测：mock 3 处，接受第 2 处 → 只有第 2 段变 |
| V4 | 未决时保存必须询问 | 冒烟：点保存 → 断言出现三选一 |
| V5 | 保存即版本、可回滚 | 单测：两次保存 → 2 版本；回滚后内容与 v1 一致 |
| V6 | 定位失效被拦 | 单测：改掉 `find` 所在段 → 该处 `stale` 且不可应用 |
| V7 | 大改降级 | 单测：41 处 → 合并为 1 枚整篇替换 |

## 6. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 刻度定位漂移 | 字体/窗口缩放/表格高度变化 | 位置用 `{paraIndex, offsetRatio}` 重算；缩放时重排 |
| 大文档 diff 卡顿 | >1000 行 | 分块计算 + 逐处懒渲染；>1M 字符降级整篇替换 |
| 版本膨胀 | 频繁保存 | 保存节流（同一分钟合并为一条，标 `auto-merge`） |
| 与自动保存冲突 | recovery 5s 恢复点 | 自动保存只写"已接受"内容；未决不入盘（B6） |
| 旧稿兼容 | 现有 bundle 无版本 manifest | 首次打开生成 `v1`，不改旧文件 |
