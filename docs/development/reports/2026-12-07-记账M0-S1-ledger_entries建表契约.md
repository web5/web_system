# 记账 M0 · S1 `ledger_entries` 建表契约（0032）

> 2026-12-07 ｜ 性质：**S1 建表的契约草案**（process-gate 流程凭证）
> 范围：仅 `migrations/0032_ledger_entries.sql` 一个新建文件 + 本地 `web_system` 库手工落库落账。**不含** S2 归一化函数、S3 agent 定义、S4 接口。
> 口径真源（只读，已冻结、本单不改）：`11-记账Agent与落地科豆AI-2026-11-27.md` **§0.1 M1–M75**（明确覆盖下文任何相反表述）、`78-M0契约实施方案-2026-11-30.md` §1.4。

---

## 1. 为什么编号是 0032 而不是 0031

| 事实 | 证据 |
|---|---|
| 磁盘既有最大编号 = `0031_rename_mini_contract_pipeline_identity.sql` | `ls migrations/*.sql \| sort \| tail` |
| 该文件 `-- @database web_system_deploy`，且已在 `web_system_deploy.schema_migrations` 落账 | 手工查 `web_system_deploy` 账本 6 条含 0031 |

→ `11` M13 与 `78` §1.4 里写的 `migrations/0031_ledger_entries.sql` **编号已被实际占用**，本单落地为 **`0032`**。凡引用 `0031_ledger_entries` 的口径一律以本文件为准。

## 2. 字段契约

基数 = `78` §1.4 草案（= `10` §2 原文 + `11` §6 增补列），再按 `11` §0.1 落五处修订。

### 2.1 相对 10 号旧版的五处修订（逐条可查）

| # | 项 | 旧（`10` 号） | 现行 | 依据 | 不这么改的后果 |
|---|---|---|---|---|---|
| 1 | `raw_text` | `VARCHAR(60)` | **`VARCHAR(255)`** | `11` **M12** | ASR 长句被截断，纠错调优样本失真；`60`/`120` 两个旧值均作废 |
| 2 | 新增列 | — | **`client_ts BIGINT`**、**`agent_confidence float`**（M12）；**`model_id` / `fallback_used` / `agent_def_id`**（M63） | `11` M12 / M63 | `client_ts` 缺 → 跨零点记账无法定基准；`agent_confidence` 用 DECIMAL/bigint 会被 **mysql2 读成 string**，比对静默错；M63 三列缺 → 合规判据 `17` C16 直接判「未实现」 |
| 3 | `direction` | `ENUM(...) NOT NULL DEFAULT 'expense'` | **`ENUM('expense','income') NULL` + 表级 `CHECK (direction IS NOT NULL)`，不写 DEFAULT** | `11` **M72** + R1 决策（2026-12-07 甲案） | 静默默认方向 = 方向记反的静默错账，月底合计错且无法归因。🔴 **仅去掉 DEFAULT 不够**：`ENUM NOT NULL` 无 DEFAULT 时 MySQL 隐式取首值 `expense`，漏传仍静默写 expense（实测 3819 前不报错）。故改可空列 + CHECK 真拦 |
| 4 | `date_precision` | 有 | **不建该列** | `11` **M31** | 月级精度是 draft 层字段、用完即弃；落库后 `occurred_at_ms` 会被误当「本月同日」，用户查某天看到不属于那天的钱 |
| 5 | `user_id` | `BIGINT` | **`VARCHAR(64)`** | `11` §6 / `78` §1.3 | 科豆 AI 用户 id 非数值，BIGINT 存不下 |

### 2.2 M63 三列的定稿类型

取自 `17` §3.2 与 `12` §6-A（两处一致）：

| 列 | 类型 | 语义 |
|---|---|---|
| `model_id` | `VARCHAR(64) NOT NULL DEFAULT ''` | **配置模型**裸名（`deepseek-v4-flash`），**非实跑值** —— `agent-engine.ts` 的 `final` payload 无 model 字段，跨进程拿不到观测值。列注释必须写死这一点 |
| `fallback_used` | `TINYINT(1) NOT NULL DEFAULT 0` | `1` = 实际回落 hy3。**默认必须是 `0` 不能是 `NULL`**：写 NULL 使「有没有回落」变三态，`SUM()` / `WHERE =0` 都算不清。性质 = **端侧上报弱证据**，对外材料不得写成「服务端观测」 |
| `agent_def_id` | `VARCHAR(32) NOT NULL DEFAULT ''` | 固定 `'ledger'`，为多 agent 留位 |

### 2.3 金额与幂等

- `amount_cents INT UNSIGNED NOT NULL` —— 整数分，禁 float/double；**`0` 是合法金额**（免费领取 / 0 元挂号，`11` M25/M30）。
- 幂等键 **`uniq_ledger_user_client (user_id, client_id)`** —— `client_id` 为端侧 uuid v4，连点/重传只落一笔（`78` §1.4、`10:58`）。
- 软删 `deleted_at DATETIME(6) NULL`，查询强制 `IS NULL`；P0 数据量小，**不**把 `deleted_at` 放进索引前缀（省写放大）。
- 辅助索引：`idx_ledger_user_time (user_id, occurred_at_ms)` 服务列表/区间/按月分组；`idx_ledger_user_cat (user_id, direction, category_code)` 服务分类占比与收支分向。

### 2.4 命名对齐

列名与 TypeORM `SnakeNamingStrategy` 推导逐字对齐（entity camelCase → 落库 snake），避免「实体与 DDL 列名漂移」这一类只在 prod（`synchronize:false`）才暴露的问题。

> **DDL 是真源**（`12` §6-A）：`synchronize:false` 下实体只影响运行时读写，列不存在就是不存在；改 entity 不建列、不改列宽、不加默认值。新增/改列只有迁移 SQL 作数。

## 3. 执行方式（不用 `apply-migrations.sh`）

`scripts/apply-migrations.sh` 已实测两类假读数（`00-交接文档.md` 坑-3）：`DRY_RUN` 输出自相矛盾（列出将应用 7 个、汇总却写「应用 0 个」）、`:118 local MYSQL_SOCKET` 遮蔽同名环境变量。

→ **手工执行**：`mysql ... web_system < migrations/0032_ledger_entries.sql`，再手工 `INSERT INTO schema_migrations(name)` 落账。密码取自 `servers/ai-service/.env` 的 `DB_PASSWORD`，经 `MYSQL_PWD` 传递、不打印不入库不在产物出现。

## 4. 验收判据（本单三条，全部实测）

| # | 判据 | 期望 |
|---|---|---|
| V1 | `SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='web_system' AND table_name='ledger_entries'` | **1** |
| V2 | `SELECT COUNT(*) FROM schema_migrations` | **29**（基线 28 + 本次 1） |
| V3 | `SHOW INDEX FROM ledger_entries` | 含 **`uniq_ledger_user_client`** |

## 5. 兼容与回滚

- 幂等：`CREATE TABLE IF NOT EXISTS`，可重复执行。
- 回滚：`DROP TABLE ledger_entries; DELETE FROM schema_migrations WHERE name='0032_ledger_entries.sql';`（表内当前零存量数据，P0 零风险）。
- 影响面：纯新增表，零改动既有表/列/索引，不影响任何存量服务。
