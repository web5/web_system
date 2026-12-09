-- @database web_system
-- 0033 · 记账账目表补批次幂等键（ledger_entries.batch_id）
--
-- 背景（`321` D-10 / `324` v4）：
--   0032 建的 `ledger_entries` **没有** batch_id 列，唯一索引只有 `uniq_ledger_user_client`。
--   于是 `POST /ai/ledger/entries/batch` 的幂等实际只按 clientId：
--   同 batchId 换一组新 clientId 重放 → **再记一批**（321 实测 23→25 行，idempotentHit=false），
--   而 DTO/controller 对外宣称「同 userId+batchId 重传返回既有批次结果」——契约与实现不一致。
--
-- 本迁移把「批次幂等」补成真的：
--   `batch_id VARCHAR(36) NULL` + `UNIQUE KEY uniq_ledger_user_batch (user_id, batch_id)`
--
-- 关键事实：
--   · `VARCHAR(36)` = uuid v4 带连字符的标准长度；单笔接口 `/entries` 写 NULL。
--   · 存量行 batch_id 全为 NULL —— MySQL 唯一索引**允许多个 NULL**，故不冲突、无需回填。
--   · 若某用户两个不同批次撞同一 batch_id，第二批判 1062 并被服务层按幂等命中返回（不双记）。
--   · 列可空 ⇒ 回滚安全：`DROP INDEX` + `DROP COLUMN` 不丢业务数据。
--
-- ⚠️ 与 0032 一致，本文件**不写 ALTER 的 IF NOT EXISTS**（MySQL 8.0 不支持），
--    但用 information_schema 判存在后再执行，保证可重复执行（同 0014/0026 的既有写法）。
--
-- 执行责任：本文件只落盘，**不在写码单里执行**。由部署角色在发布窗口对 local 库执行，
--          并在 prod 手工执行（prod 为 synchronize:false，DDL 只有本文件作数）。
--
-- 契约文档：docs/development/reports/2026-12-09-P1修复实施规格-D2D3D4D5D9D10-rd-engineer.md §2.4

SET @col_exists := (
  SELECT COUNT(*)
    FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 'ledger_entries'
     AND COLUMN_NAME = 'batch_id'
);
SET @ddl := IF(
  @col_exists = 0,
  'ALTER TABLE `ledger_entries` ADD COLUMN `batch_id` VARCHAR(36) NULL COMMENT ''批次幂等键（uuid v4）；单笔接口与存量行为 NULL'' AFTER `client_id`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @idx_exists := (
  SELECT COUNT(*)
    FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 'ledger_entries'
     AND INDEX_NAME = 'uniq_ledger_user_batch'
);
SET @ddl := IF(
  @idx_exists = 0,
  'ALTER TABLE `ledger_entries` ADD UNIQUE KEY `uniq_ledger_user_batch` (`user_id`,`batch_id`)',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
