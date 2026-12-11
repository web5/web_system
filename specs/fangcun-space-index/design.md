# 设计方案 · fangcun-space-index

> 状态：已实现 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)

## 0. 结论先行

`kb.index` 支持文件或目录：文件走 `indexSingleFile`（只 upsert 该文件，不清理），
目录走 `scanAndIndex`；`kb.search` 的 root 先用 `normalizePath` 展开 `~` 再交给 `searchIndex`。

## 1. 改动

| 需求 | 落点 | 做法 |
|---|---|---|
| FR-1 | `tools/kb.ts` | 目录：原 scanAndIndex；summary 置前 |
| FR-2 | `indexer/scan.ts` + `tools/kb.ts` | 新增 `indexSingleFile(db, filePath)` |
| FR-3 | `tools/kb.ts` | `normalizePath(raw.root)` |
| FR-4 | `tools/kb.ts` | data 顺序：summary → 计数 → stats |
| FR-5 | `indexer/search.ts` | 0 命中 note 改写 |
| FR-6 | `tools/kb.ts` | reused → 「索引已是最新」 |

## 2. 风险

| 风险 | 处置 |
|---|---|
| 单文件索引与目录索引重复 | `indexOneFile` 按 path+mtime 复用，不会重复计块 |
| 目录索引清理误删单文件条目 | 单文件不清理；目录扫描会按 seen 清理，属预期 |
