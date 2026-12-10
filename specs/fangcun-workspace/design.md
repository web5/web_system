# 设计方案 · fangcun-workspace

> 状态：实施中 ｜ 2026-12-10
> 上游：[`requirements.md`](./requirements.md)（判据单一事实源，本文件不复述）

## 0. 结论先行

**一个纯函数 `workspaceScaffold.ts` 定义「有哪些目录/文件、用途、AI 权限、各语言名字」，
主进程 `workspace.ts` 只负责按清单落盘（幂等、不覆盖），渲染层只负责展示这张表。**
目录名不硬编码：运行时用 key（`home/work/knowledge/creations/leisure`），实际名字从
`.fangcun/workspace.json.paths` 读。

## 1. 方案对比

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 代码里写死中文目录 | 最快 | 多语言/改名必坏 | 不选 |
| B 按语言生成清单，manifest 记实际路径 | 多一层解析 | 需要 key 化 | **选** |
| C 用户自定义目录 | 最灵活 | 与「空间稳定」卖点冲突 | 不选（V1） |

## 2. 数据与接口

```ts
// packages/scenario-core/src/workspaceScaffold.ts
export type WorkspaceLocale = 'zh-CN' | 'en-US';
export type AiAccess = 'none' | 'read' | 'propose-write' | 'write';

export interface ScaffoldEntry {
  key: string;              // 稳定 key（home/work/knowledge/creations/leisure/...）
  kind: 'dir' | 'file';
  path: string;             // 相对空间根，已按语言解析
  purpose: string;          // 人读用途（UI 表格 + 说明文档共用）
  ai: AiAccess;
  userEditable: boolean;
  content?: string;         // 仅 file；不存在才写
}

export const SCAFFOLD_VERSION = 1;
export function normalizeLocale(input: unknown): WorkspaceLocale;
export function localePack(locale: WorkspaceLocale): LocalePack;
export function resolveScaffold(locale: WorkspaceLocale): ScaffoldEntry[];
export function renderReadme(locale: WorkspaceLocale, spaceName: string): string;
export const REQUIRED_ENGLISH_PATHS: string[]; // .fangcun/workspace.json 等
```

**workspace.json（机器契约，固定英文）**

```json
{
  "schemaVersion": 1,
  "id": "ws_...",
  "name": "我的空间",
  "root": "/Users/x/Documents/投研",
  "spaceRoot": "/Users/x/Documents/投研/方寸空间",
  "locale": "zh-CN",
  "scaffoldVersion": 1,
  "createdAt": "2026-12-10T...",
  "paths": {
    "home": "00-中枢",
    "work": "10-工作与办公",
    "knowledge": "20-知识资产",
    "creations": "30-创作与产物",
    "leisure": "40-阅读与娱乐"
  }
}
```

## 3. 关键流程

1. 首次启动 → 语言选择（默认系统）→ 目录选择（系统对话框）。
2. 主进程 `workspace:get`：若 `config.workspaceId` 存在则读 manifest；否则返回 `null` → 渲染层进引导。
3. `workspace:init({ root, locale })`：
   - realpath + lstat（拒绝软链根、敏感路径、非目录）；
   - 读已有 `.fangcun/workspace.json`：有则复用 id/createdAt，缺则新建；
   - 遍历 `resolveScaffold(locale)`：dir → mkdir -p；file → 仅在不存在时写；
   - 写 `workspace.json` / `scaffold.json`（记录每项 created/existing）；
   - 审计 `workspace.init`；返回 manifest + 权限表数据。
4. 渲染层展示权限表 → 「开始使用」→ 回到主界面；后台索引该空间。
5. 切界面语言：只改 UI locale；目录名不变。

## 4. 初始化算法（幂等）

```
ensure(root)
if symlink(root) or sensitive(root) or !dir(root) → error
spaceRoot = join(root, pack.spaceRoot)
mkdir(spaceRoot)
manifest = read(.fangcun/workspace.json) ?? newManifest()
for entry in scaffold(locale):
  target = join(spaceRoot, entry.path)
  if entry.kind == dir: mkdir(target); mark exists/created
  else:
    if exists(target): mark existing（不读不写）
    else: write(entry.content ?? ''); mark created
write manifest（不覆盖 createdAt/id；更新 scaffoldVersion/locale=原值）
write scaffold.json {version, entries}
write audit
```

## 5. UI（首启引导）

- 全屏三步：语言 → 目录 → 空间就绪（权限表）。
- 权限表列：路径 · 用途 · AI 读 · AI 写 · 人改；数据来自 `resolveScaffold`。
- 底部按钮：`在 Finder 中打开` / `复制路径` / `开始使用`。
- 未初始化时主界面仍可打开，但对话区提示「先选空间」。

## 6. 迁移（R1 改名）

1. 启动检测 `~/.scenariodesk` 存在、`~/.fangcun` 不存在 → 升级向导；
2. 先完成空间选择与初始化；
3. 配置/索引/审计/会话复制到 `~/.fangcun`；旧产物复制到 `<space>/30-创作与产物/`；
4. 旧目录保留一个版本周期；失败回退（旧目录不删）。

## 7. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P1 | `workspaceScaffold.ts` + 单测 | 中英文清单正确；README 与权限表同源 |
| P2 | `workspace.ts` 初始化 + 单测 | 幂等、不覆盖、软链/敏感拒绝 |
| P3 | IPC + 首启引导 UI + 冒烟 | 首次启动走完三步；权限表 8 行 |
| P4 | 改名 R1 + 数据迁移 | 显示名/目录/迁移一步完成，可回退 |

## 8. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | 中英文目录各自正确 | 单测 `workspaceScaffold.test.ts` |
| V2 | 幂等：二次初始化 created=0 | 单测 `workspace.test.ts` |
| V3 | 非空目录不覆盖 | 单测（预置文件 + hash 对比） |
| V4 | 软链/敏感/非目录拒绝 | 单测 |
| V5 | README 与权限表一致 | 单测（同一 scaffold 渲染） |
| V6 | 首启三步可用 | 冒烟（引导 DOM + manifest 落盘） |

## 9. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 用户选了已有项目目录 | 初始化写文件 | 只写清单内、只补缺失、不覆盖；权限表先展示 |
| 语言选错 | 用户选错 | 目录名保持不变，UI 可切；改名是显式操作 |
| 迁移失败 | 磁盘/权限 | 旧目录不删，可回退；迁移记录审计 |
| 回滚 | 初始化异常 | 删 `<space>/.fangcun` 再重试；不会影响用户文件 |
