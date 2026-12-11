# 需求 spec · fangcun-space-index

> 状态：实施中 ｜ 2026-12-11
> 关联代码：`apps/fangcun/src/main/{tools/kb,indexer/{scan,search,db,queue,watcher,schema},indexer/extract/*}.ts`
> 下游文档：[`design.md`](./design.md) · 工程计划 `…/16-空间索引M1-实施计划.md` · 产品方案 `…/17-空间索引M1-产品方案.md`

## 0. 一句话背景

**V0（已实现）**：用户说「索引这个文件」→ 模型先 `file.read` 再 `kb.index`，工具显示成功，但 `kb.search` 搜不到，
模型于是自相矛盾（先说索引完成、后说没索引）。根因是搜索的 root 用了 `~/Downloads` 未展开，
以及 `kb.index` 只支持目录、没有明确摘要。

**M1（本 spec 追加）**：索引从「手动跑一次全量扫」升级为「**改完几秒内可搜**」：
`fs.watch` 增量 + 后台队列、docx/pdf/xlsx 抽正文、schema v1→v2 幂等迁移、并发与一致性自证。
检索侧的三层喂法/意图/裁决在 `fangcun-retrieval-context`，评测与埋点在 `fangcun-index-evaluation`，本 spec 不重复。

## 1. 范围

| 编号 | 目标（M1） |
|---|---|
| G1 | 工作区里的 md 保存后 **5 秒内**可被 `kb.search` 命中（不重切未变文件） |
| G2 | docx / xlsx / pdf **抽正文**入库可检索，抽不出必须给原因 |
| G3 | schema `'1'→'2'` 幂等迁移：只加表、不改旧表、绝不重建 FTS |
| G4 | watcher 与 IPC 并发写不报 `SQLITE_BUSY` |
| G5 | 一致性可自证（`kb.audit` 对账，用户可点） |

非目标：向量检索/重排（M2）、GBK 编码扩展（M1.5）、PPT/老版 doc/xls（M1 仍只记元数据）。

## 2. 功能需求（FR）+ 验收判据（EARS）

| 编号 | 需求 | 验收判据（EARS） |
|---|---|---|
| FR-1 | 目录索引 | 当 path 是目录时，系统应扫描并入库，返回 scanned/indexed/skipped 摘要。 |
| FR-2 | 单文件索引 | 当 path 是文件时，系统应只索引该文件（不清理目录其它文件），返回摘要。 |
| FR-3 | root 展开 | 当 `kb.search.root` 含 `~/` 时，系统应展开为绝对路径再过滤，使得 `~/Downloads` 与绝对路径结果一致。 |
| FR-4 | 摘要前置 | 当工具结果回灌模型时，`summary` 应排在数据前面，避免截断后模型只看到数字。 |
| FR-5 | 未命中说明 | 当搜索 0 命中时，note 应说明「若目录已索引，可能是文件里没有该词」。 |
| FR-6 | 文件复用 | 当单文件内容未变化时，系统应返回「索引已是最新」，不虚报新增块数。 |
| FR-7 | 增量监听 | 当工作区文件被增/改/删，系统应在 **5 秒内**更新索引；同一路径 600ms 内多次事件只处理一次。 |
| FR-8 | 队列纪律 | 当多个变更并发进入，系统应串行处理且每 200 个文件让出主进程一次，使得起窗与输入不卡顿。 |
| FR-9 | 兜底对账 | 当 fs.watch 漏事件（限流/网络盘），系统应每 10 分钟做一次轻量对账（只比 mtime+size），修正差异并计数。 |
| FR-10 | docx 抽取 | 当索引 docx，系统应抽取 `word/document.xml` 的段落与标题，`text_status='indexed'`。 |
| FR-11 | xlsx 抽取 | 当索引 xlsx，系统应按行抽取单元格（`a\tb\tc`），`heading_path` 记 sheet 名。 |
| FR-12 | pdf 抽取 | 当索引有文本层的 pdf，系统应抽取正文并按页切块（`page` 字段），`line_start/line_end` 为页内行序。 |
| FR-13 | 抽取失败诚实 | 当抽取失败（加密/扫描件/编码不支持/超限），系统应写 `text_status='unsupported'` + `detail` 原因，**不得**入空块。 |
| FR-14 | 迁移 | 当 `meta.schema_version` ≠ `'2'`，系统应在一个事务内 `CREATE TABLE IF NOT EXISTS` 并回填，成功后才写版本号；中途失败下次重跑且幂等。 |
| FR-15 | 并发 | 当 watcher 与 IPC 同时写库，系统应通过 WAL + `busy_timeout=3000` + 单写者队列避免失败。 |
| FR-16 | 一致性自证 | 当用户点「校验索引」或每日定时，系统应输出缺失/多余/内容不一致数，并可一键修复（只动索引，不动磁盘）。 |
| FR-17 | 生命周期 | 当应用就绪且 `config.indexWatch !== false`，系统应启动监听；`before-quit` 停止监听与队列。 |

## 3. 边界与反例

| 编号 | 边界 | 期望 |
|---|---|---|
| B1 | 路径不存在 | 明确报错 |
| B2 | 敏感/越界路径 | 拒绝 |
| B3 | 单文件为 docx/pdf | **M1 起抽正文**；抽不出按 FR-13 记原因（不再是"只记元数据"的默认） |
| B4 | fs.watch 在 macOS 丢事件 | 由 10 分钟对账兜底；事件只是加速器，**不得**把事件当真源 |
| B5 | 加密 pdf / 无文本层扫描件 | `unsupported` + 原因「需 OCR」，**不得**入空块拖低检索 |
| B6 | zip 解压炸弹（docx/xlsx） | 单条目解压后 ≤64MB、条目 ≤5000、`document.xml` ≤32MB，超限即失败并记原因 |
| B7 | 迁移中途断电/崩溃 | 不写版本号，下次重跑；**不得**产生重复行 |
| B8 | 迁移遇到旧库被另一进程锁 | 等待 `busy_timeout`，超时则跳过本次启动（下次再试），**不得**删库重建 |
| B9 | 删除文件后 watcher 事件丢失 | 对账发现「索引有、磁盘无」→ 删索引条目；**不得**动磁盘 |
| B10 | 大目录（20k 文件） | 首屏不扫描（后台慢跑），主进程内存 ≤400MB |

## 4. 非功能需求（NFR）

| 维度 | 要求 |
|---|---|
| 时延 | 改文件 → 可搜 p95 ≤5s；`kb.search` p95 ≤150ms |
| 一致性 | 对账不一致率 ≤1%；事件丢失补偿次数可观测 |
| 迁移 | 1 万文件库迁移 <2s；幂等（重跑结果一致） |
| 资源 | 20k 文件扫描峰值内存 ≤400MB；不阻塞 UI（分批让出） |
| 安全 | 只读用户磁盘；写库为应用私有目录；敏感目录沿用 `safety/paths.ts` |

## 5. 验证

| 判据 | 方式 |
|---|---|
| V1 | `kb.index` 文件 → mode=file |
| V2 | `kb.search root=~/Downloads` 与绝对路径命中一致 |
| V3 | 0 命中 note 不再误导「没建索引」 |
| V4 | 单测/冒烟不回归 |
| V5 | 存盘一个 md → 5s 内搜索命中（冒烟 + 单测） |
| V6 | 删除文件 → 索引条目消失，且不删磁盘文件 |
| V7 | 索引一个真 docx/pdf → 正文可检索，坐标类型正确（段/页） |
| V8 | 造一份 v1 库 → 迁移后 v2 表存在、`chunks` 行数不变、搜索仍命中 |
| V9 | 重复迁移 → 不产生重复行 |
| V10 | `kb.audit` 三分类计数正确，可修复 |
| V11 | 并发：watcher 写 + IPC 检索同时进行 → 无 `SQLITE_BUSY` 抛错 |

## 变更日志

- 2026-12-11 建立 spec（单文件索引 / root 展开 / 摘要）。
- 2026-12-11 M1 追加：FR-7~FR-17（增量监听 / 队列 / 对账 / office 抽取 / 迁移 / 并发 / 自证 / 生命周期），
  B3 由「只记元数据」改为「抽正文，抽不出记原因」，状态 已实现 → 实施中。
- 2026-12-11 M1 阶段 1 落地：`indexer/queue.ts`（防抖/去重/串行/让出，5 单测）+ `indexer/watcher.ts`（fs.watch recursive + 过滤 + 10 分钟对账 + 状态自证，5 集成测试）+ `db.ts`（busy_timeout=3000、deleteFileByPath、listFileStates）+ `config.indexWatch/indexReconcileMinutes` + 主进程生命周期（就绪 1.5s 后启动、退出停止）。FR-7/8/9/15/17 已实现；office 抽取（FR-10~13）与 schema v2（FR-14）在阶段 2/3。
- 2026-12-11 M1 阶段 2a 落地（docx/xlsx）：`indexer/extract/{zip,docx,xlsx,index}.ts`（零依赖 ZIP + 段落/行号坐标 + 失败写原因）、`files.detail` 列（幂等 ALTER）、`scan.ts` office 分支；真夹具 `__fixtures__/sample.{docx,xlsx}`。FR-10/FR-11/FR-13 已实现；FR-12（pdf）在下一片，抽不到仍记 unsupported + 原因。单测 398（+11）、冒烟 54/54。
- 2026-12-11 M1 阶段 2b 落地（pdf）：`indexer/extract/pdf.ts`（零依赖：对象扫描 + stream 解压 + ToUnicode CMap + 线性内容流扫描；扫描件/加密明确报原因；一个 content stream 当一页）、`chunks.page` 写页码、`extract/index.ts` pdf 分支。FR-12 已实现（限「有文本层的 pdf」，扫描件如实报 unsupported）。真夹具 `sample-{en,zh}.pdf`（cupsfilter 生成，中文走 ToUnicode）。单测 401（+3）、冒烟 54/54。
- 2026-12-11 M1 阶段 3 落地（schema v1→v2）：`indexer/schema.ts`（五张表 + 事务四步 + 幂等回填 file_events/artifact_index + 失败回滚不写版本）、`db.ts` 改为由迁移器写版本（删掉「每次 open 无条件覆盖」旧实现，迁移失败只记 `lastMigrationError` 不阻断起窗）。真实库实测升级：`schema_version=2`、五表齐、`chunks` 333 行不变、`file_events +77`、`artifact_index +12`。单测 405（+4）、冒烟 54/54。
