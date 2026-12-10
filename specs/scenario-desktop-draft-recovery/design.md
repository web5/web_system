# 设计方案 · scenario-desktop-draft-recovery

> 状态：已实现 ｜ 2026-12-10
> 上游：[`requirements.md`](./requirements.md)（判据的单一事实源，本文件不复述）

## 0. 结论先行

**保存走「临时文件 + rename」原子写，覆盖前留一份 `.bak`；编辑中每 5s 写一份
`04-article/.recovery/<file>`；打开草稿时若恢复点比正文新，就在编辑器上方给一条
「恢复 / 忽略」提示。** 不引入数据库、不加依赖、不自动覆盖用户内容 —— 恢复必须人手确认。

## 1. 方案对比

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 文件级 | `.tmp` + rename；`.bak`；`.recovery/` 快照 | 需要处理路径/清理/新旧判定 | **选**：零依赖，随产物目录一起搬走 |
| B SQLite 草稿表 | 把正文写进本地库 | 产物不再是 markdown 真源，导出/迁移复杂 | 不选（违背「产物即文件」） |
| C 只做 `.bak` | 覆盖前备份 | 防误改，但崩溃时最后 5s 仍丢 | 不选（不够） |

## 2. 数据与接口

**磁盘布局**

```
04-article/
├── draft-v1.md            # 正文（真源）
├── draft-v1.md.bak        # 上一版（覆盖前写入，单份）
└── .recovery/
    └── draft-v1.md        # 编辑中的快照（每 5s；保存成功后删除）
```

**主进程模块** `src/main/recovery.ts`（纯逻辑 + fs，便于单测）

```ts
export function bakPathFor(target: string): string;        // `${target}.bak`
export function recoveryPathFor(target: string): string;   // 同目录 .recovery/<basename>
export function isRecoveryNewer(recoverMtimeMs: number, draftMtimeMs: number): boolean;
export async function saveDraftAtomic(target: string, content: string): Promise<{ bakWritten: boolean }>;
export async function writeRecovery(target: string, content: string): Promise<void>;
export async function readRecovery(target: string): Promise<{ content: string; mtime: string } | null>;
export async function clearRecovery(target: string): Promise<void>;
```

**IPC**（全部经 `ipc/guard`，路径限定 artifacts 内）

| 通道 | 入参 | 返回 |
|---|---|---|
| `doc:save`（既有） | `{path, content}` | 原子写 + `.bak`；成功后清 `.recover` |
| `doc:recover` | `{path, content}` | `{ok}`（写快照） |
| `doc:recoverCheck` | `{path}` | `{exists, mtime?, content?}`（只在恢复点更新时回内容） |
| `doc:recoverClear` | `{path}` | `{ok}` |

## 3. 关键流程

1. **编辑变脏** → 800ms 防抖保存（既有）；同时启动 5s 定时器写 `.recover`。
2. **保存成功** → `dirty=false`、删 `.recover`、状态栏「已保存 HH:mm:ss」。
3. **保存失败** → 状态栏持续提示 + 指数退避重试（800ms→1.6s→3.2s，最多 3 次）；
   `.recover` 继续存在，崩溃也不丢。
4. **打开草稿**（bundleOpen / 打开文本）→ 主进程返回后，渲染层调 `recoverCheck`：
   - 恢复点不存在或比正文旧 → 什么都不做；
   - 更新 → 编辑器上方出现恢复条：「发现未保存内容（HH:mm:ss）」[恢复][忽略]；
   - 恢复 → `setContent` + 立即保存；忽略 → `recoverClear`。
5. **关窗/切稿** → 不自动清理 `.recover`（崩溃恢复依赖它）；只在下一次成功保存时清。

## 4. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P1 | `recovery.ts` + 单测（路径/新旧判定/原子写/备份） | 单测 ≥ 5 条 |
| P2 | `doc:save` 接原子写 + `.bak` + 清 recover；新增 3 个 IPC | 冒烟 2 条（备份内容、recover 生命周期） |
| P3 | 渲染层 5s 快照 + 恢复条 + 退避重试 | 手工验 + 冒烟（IPC 层） |
| P4 | 多窗口/多进程写锁（同 bundle 串行） | 本轮先做单进程串行（同一路径写链） |

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | 保存两次后 `.bak` 是第一次内容 | 单测 + 冒烟（读文件） |
| V2 | 写一半 kill 不产生半截正文 | 单测（原子写顺序）+ 手工 kill -9 |
| V3 | `.recover` 只在存在且更新时被识别 | 单测 `isRecoveryNewer` |
| V4 | 保存成功清 `.recover`；失败保留 | 单测 + 冒烟 |
| V5 | 打开时提示恢复、忽略后不再提示 | 手工验（UI 恢复条） |

## 6. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| `.bak` 覆盖掉更有价值的版本 | 连续快速保存 | 只在磁盘路径变化时写一次？先保留单份并在设置页说明 |
| 恢复点把旧内容当新内容 | 时钟回拨/文件系统 mtime 精度 | 以 `mtime + 内容不同` 双条件判定 |
| 快照写得太勤影响性能 | 大文件 + 5s | 只写正文，不做压缩；>1MB 降到 30s |
| 回滚 | 恢复逻辑异常 | 保存主链路不依赖恢复文件；删 `.recovery/` 即可回到旧行为 |
