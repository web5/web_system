# 设计方案 · fangcun-space-browser

> 状态：已评审确认 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)（需求与验收判据的单一事实源，本文件不复述）

## 0. 结论先行

做一个**全屏浮层**（不是新页面），左树右预览，浮层不卸载编辑器（`v-show` + `keep-alive`），所以关掉不丢当前写作状态。只读判定读 `fangcun-edit-authorization` 的 `grant:check`，本文件不自己判权限。树复用现有 `workspace:tree`，新增 `space:reveal` 与 `space:mutate`。

## 1. 方案对比

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 全屏浮层覆盖 | `v-show` 覆盖在写作模式之上 | 需处理快捷键冲突 | **选**：不打断当前文档、返回即恢复 |
| B 独立路由页 | `/space` | 写作态要保存/恢复，易丢稿 | 不选 |
| C 抽屉（右侧） | 复用产物抽屉 | 树太窄，预览憋屈 | 不选 |

## 2. 数据与接口

```ts
// 复用
handle('workspace:tree', () -> { spaceRoot, nodes })              // 现有，3 层 ≤500
handle('doc:openPath', { path })                                   // 现有，只读打开

// 新增
handle('space:reveal', { path }) -> { ok: true }                   // FR-7：展开并选中
handle('space:mutate', { op: 'mkdir'|'rename'|'delete', path, name? }) -> { ok, path? }
handle('space:search', { q, mode: 'name'|'content' }) -> { nameHits[], contentHits[] }
// 只读判定（消费授权）
handle('grant:check', { path, level: 'edit'|'ai-write' }) -> { ok, reason? }
```

`space:search` 的 `content` 分支内部调用 `searchIndex()`，返回已有 `citation.locator`，不新造结构。

## 3. 关键流程

1. ⌘⇧O → 浮层 `v-show`；首次打开拉树（缓存 60s，可手动刷新）。
2. 点文件 → 依据扩展名选预览器：
   - `.md` → 富文本（TipTap 只读）/ 源码切换；
   - 图片 → `<img>` + 尺寸；
   - `docx/pdf/xlsx` → 元数据卡 + 「正文未抽/已抽 N 块」；
   - 其它 → 「无法预览」。
3. 只读判定：`inSpace(path) ? 'edit' : grant:check(path,'edit')`；锁定态显示「修改授权」。
4. 搜索：`name` 走本地树过滤；`content` 走 `space:search`，点结果 → 打开文件 + 滚动到 `lineStart`。
5. 关闭：`Esc`/遮罩 → `v-show=false`，焦点回到原编辑器。

## 4. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P1 | 浮层 + 树 + md/源码预览 + 关闭 | 开合 200ms 内、不丢编辑器内容 |
| P2 | 只读判定 + 「修改授权」入口（依赖授权 spec） | 外部文档默认锁、授权后解锁 |
| P3 | 搜索（名/内容）+ `space:reveal` + 新建/改名/删 | 搜索结果可定位；删除有确认 |

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | ⌘⇧O 打开 <200ms、Esc 关闭 | 冒烟：计时 + DOM 断言 |
| V2 | 外部文档默认只读 | 冒烟：索引目录文件 → 锁标记存在、编辑器 `contenteditable=false` |
| V3 | 授权后可编辑 | 冒烟：点头授权 → 保存成功 |
| V4 | 搜索定位到行 | 冒烟：搜一个词 → 打开文件并断言滚动位置 |
| V5 | 越界路径拒绝 | 单测：`../`、软链、敏感名 → 拒绝 |

## 6. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 浮层与写作模式快捷键冲突 | ⌘S/⌘K | 浮层打开时拦截并限定作用域（只作用于预览区） |
| 大目录树卡顿 | >2000 项单层 | 单层 500 截断 + 「继续加载」 |
| 预览与磁盘不同步 | 外部改文件 | 打开时按 `mtime` 判断，变化则提示「文件已更新，重新加载」 |
| 授权绕过 | 渲染层伪造状态 | 保存/写入一律由主进程 `grant:check` 复核（渲染层只做展示） |
