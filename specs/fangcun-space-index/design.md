# 设计方案 · fangcun-space-index

> 状态：实施中 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)（需求与验收判据的单一事实源，本文件不复述）

## 0. 结论先行

**V0**：`kb.index` 支持文件或目录：文件走 `indexSingleFile`（只 upsert 该文件，不清理），
目录走 `scanAndIndex`；`kb.search` 的 root 先用 `normalizePath` 展开 `~` 再交给 `searchIndex`。

**M1**：在不动 `chunks/chunks_fts` 的前提下加三条边：
①`watcher` 把文件事件转成单文件索引任务（经 `queue` 去抖、串行）；
②`extract/*` 给 docx/xlsx/pdf 抽正文，抽不出写原因；
③`schema` 做 v1→v2 幂等迁移（只加表）。

## 1. V0 改动

| 需求 | 落点 | 做法 |
|---|---|---|
| FR-1 | `tools/kb.ts` | 目录：原 scanAndIndex；summary 置前 |
| FR-2 | `indexer/scan.ts` + `tools/kb.ts` | 新增 `indexSingleFile(db, filePath)` |
| FR-3 | `tools/kb.ts` | `normalizePath(raw.root)` |
| FR-4 | `tools/kb.ts` | data 顺序：summary → 计数 → stats |
| FR-5 | `indexer/search.ts` | 0 命中 note 改写 |
| FR-6 | `tools/kb.ts` | reused → 「索引已是最新」 |

## 2. M1 架构

```
fs.watch(root,{recursive}) ──► watcher.ts ──过滤(敏感/隐藏/依赖/扩展名)──► queue.ts
                                  ▲                                    │ 去重 Map + 600ms 防抖
                                  │                                    ▼ 串行单写者
        每 10 分钟对账（mtime+size）                                 scan.indexOneFile()
                                  │                                    │
                                  └────────── 差异修正 ◄───────────────┤
                                                                       ▼
                                                     extract/{docx,xlsx,pdf} → chunkText → chunks + chunks_fts
```

| 需求 | 落点 | 做法 |
|---|---|---|
| FR-7 | `indexer/watcher.ts` | `fs.watch(root,{recursive:true})`；`rename` 后 `stat` 判增删；同一路径 600ms 合并 |
| FR-8 | `indexer/queue.ts` | `Map<path, task>` 去重；单写者；每 200 文件 `setImmediate` 让出 |
| FR-9 | `watcher.ts` | 定时对账：与 `files(path,size,mtime)` 比对，修正并计数（埋 `index_audit`） |
| FR-13 | `scan.ts` | `PENDING_EXTENSIONS` 分支改为：可抽 → `extract`，不可抽/失败 → `unsupported` + `detail` |
| FR-15 | `indexer/db.ts` | `openIndexDb` 加 `PRAGMA busy_timeout=3000` |
| FR-17 | `main/index.ts` | `whenReady` → `startIndexWatcher()`；`before-quit` → `stop()` |

## 3. office 抽取（零新依赖）

| 格式 | 解析 | 坐标口径 | 上限 |
|---|---|---|---|
| docx | 自研 ZIP 中央目录 + `zlib.inflateRawSync` → `word/document.xml`，按 `<w:p>` 段落与 `<w:pStyle>` 标题 | `kind='paragraph'`；`heading_path`=最近标题；`line_start/line_end`=**段序号**（`¶n`） | `document.xml` ≤32MB |
| xlsx | 同 ZIP + `xl/sharedStrings.xml` + `xl/worksheets/sheet*.xml` → 每行一条 TSV | `kind='row'`；`heading_path`=sheet 名；`line_start`=**真实行号** | 单元格总数 ≤50 万 |
| pdf | xref/ObjStm → `FlateDecode` → 内容流 `Tj/TJ/'/"` → 字体 `ToUnicode` CMap 映射 | `kind='page'`；`page`=页码；`line_start/line_end`=页内行序 | 页数 ≤500、单页文本 ≤50KB |
| doc/xls/ppt/pptx | 不抽（老二进制/版面无关） | — | 记 `unsupported` + 原因 |

> 🔴 为什么零依赖：仓库 lockfile 手工维护（pnpm 9 格式 + pnpm 11 装树），引 `pdfjs-dist` 会破「手补 3 行」纪律；
> 自研 PDF 抽取只覆盖有文本层的常见 pdf，抽不出就诚实记原因（B5）。M2 若覆盖率不足再单独评估。

## 4. schema v1 → v2

| 表 | 用途 |
|---|---|
| `file_events` | created/modified/moved/deleted + sha256 前后 |
| `artifact_index` | bundle 目录/任务/稿数/manifest 哈希 |
| `index_events` | 埋点（见 `fangcun-index-evaluation`） |
| `index_changes` | 索引变更日志（建索引/迁移/规则/同义词），供 `fangcun-smartness` 归因 |
| `score_snapshots` | 每日聪明度快照（见 `fangcun-smartness`） |

迁移四步（每步可回滚、不删数据）：
1. 读 `meta.schema_version`，已是 `'2'` → 跳过；
2. 事务内 `CREATE TABLE IF NOT EXISTS`（**不改旧表、不重建 FTS**）；
3. 回填：`file_events` 以当前 sha256 补基线事件；`artifact_index` 扫 `artifacts/` manifest；
4. 写 `meta.schema_version='2'`；任一步失败不写版本号，下次重跑（幂等）。

> 🔴 必须先修 `db.ts` 里「每次 open 无条件覆盖版本号」那行——否则迁移器永远认为已是最新。

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1–V4 | V0 判据不回归 | 现有单测 + 冒烟 |
| V5 | 存盘 → 5s 内命中 | 单测（真 tmpdir + 真 watch）+ 冒烟 |
| V6 | 删除 → 索引条目消失、磁盘文件仍在 | 单测 |
| V7 | docx/pdf 正文可检索、坐标类型正确 | 单测（夹具 docx/pdf/xlsx）+ 冒烟 |
| V8/V9 | 迁移幂等、旧 chunks 不动 | 单测（造 v1 库） |
| V10 | audit 三分类 | 单测 |
| V11 | 并发无 BUSY | 单测（两个连接交替写） |

## 6. 风险

| 风险 | 处置 |
|---|---|
| 单文件索引与目录索引重复 | `indexOneFile` 按 path+sha 复用，不会重复计块 |
| 目录索引清理误删单文件条目 | 单文件不清理；目录扫描按 seen 清理，属预期 |
| fs.watch 丢事件 | 10 分钟对账兜底（B4），事件只加速 |
| 自研 zip/pdf 解析器 bug | 用真夹具（textutil/cupsfilter 生成）+ 上限保护 + 失败记原因，不静默 |
| 大目录扫描卡 UI | 队列分批让出；首屏不扫描 |
| 迁移与旧库锁冲突 | `busy_timeout` + 失败跳过本次启动（B8） |
