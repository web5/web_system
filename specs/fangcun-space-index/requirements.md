# 需求 spec · fangcun-space-index

> 状态：已实现 ｜ 2026-12-11
> 关联代码：`apps/scenario-desktop/src/main/{tools/kb,indexer/scan,indexer/search}.ts`
> 下游文档：[`design.md`](./design.md)

## 0. 一句话背景

用户说「索引这个文件」→ 模型先 `file.read` 再 `kb.index`，工具显示成功，但 `kb.search` 搜不到，
模型于是自相矛盾（先说索引完成、后说没索引）。根因是搜索的 root 用了 `~/Downloads` 未展开，
以及 `kb.index` 只支持目录、没有明确摘要。

## 1. 功能需求（FR）+ 验收判据（EARS）

| 编号 | 需求 | 验收判据（EARS） |
|---|---|---|
| FR-1 | 目录索引 | 当 path 是目录时，系统应扫描并入库，返回 scanned/indexed/skipped 摘要。 |
| FR-2 | 单文件索引 | 当 path 是文件时，系统应只索引该文件（不清理目录其它文件），返回摘要。 |
| FR-3 | root 展开 | 当 `kb.search.root` 含 `~/` 时，系统应展开为绝对路径再过滤，使得 `~/Downloads` 与绝对路径结果一致。 |
| FR-4 | 摘要前置 | 当工具结果回灌模型时，`summary` 应排在数据前面，避免截断后模型只看到数字。 |
| FR-5 | 未命中说明 | 当搜索 0 命中时，note 应说明「若目录已索引，可能是文件里没有该词」。 |
| FR-6 | 文件复用 | 当单文件内容未变化时，系统应返回「索引已是最新」，不虚报新增块数。 |

## 2. 边界

| 编号 | 边界 | 期望 |
|---|---|---|
| B1 | 路径不存在 | 明确报错 |
| B2 | 敏感/越界路径 | 拒绝 |
| B3 | 单文件为 docx/pdf | 只记元数据（与目录索引一致） |

## 3. 验证

| 判据 | 方式 |
|---|---|
| V1 | `kb.index` 文件 → mode=file |
| V2 | `kb.search root=~/Downloads` 与绝对路径命中一致 |
| V3 | 0 命中 note 不再误导「没建索引」 |
| V4 | 单测/冒烟不回归 |

## 变更日志

- 2026-12-11 建立 spec（单文件索引 / root 展开 / 摘要）。
