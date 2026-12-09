-- @database web_system
-- 0034 · P1「批次级唯一」：建批次身份表 + 行上唯一索引降级为普通索引
--
-- 背景（`332` P0-1 / `333` 语义 A′ / `334` 施工单）：
--   0033 给 `ledger_entries.batch_id` 加了 `UNIQUE (user_id, batch_id)`，但批量接口
--   **每笔明细都写同一个 batch_id** ⇒ N≥2 笔的第 2 行必 1062 ⇒ 整批 ROLLBACK ⇒ 409/4090。
--   一行批次在关系上本就是 1:N，唯一性应落在「批次」而不是「行」。
--
-- 本迁移做两件事（缺一不可）：
--   ① 建 `ledger_batches`：`PRIMARY KEY (user_id, batch_id)` —— 批次级唯一性的**唯一** DB 载体。
--   ② `ledger_entries` 索引降级：`uniq_ledger_user_batch`（UNIQUE）→ `idx_ledger_user_batch`（普通）。
--      🔴 **两支都必须写**：只 CREATE 不 DROP ⇒ 唯一那条还在、照样 1062，且能蒙过「索引存在」的检查
--      （= 修复假生效，`330` 附录 D.8 陷阱 3）。
--
-- 与 entity 的对齐纪律（`330` 附录 D.8 陷阱 1/2）：
--   · `ledger-batch.entity.ts` 的 `@PrimaryColumn` 显式 `length: 64 / 36`（默认 255 会触发 `CHANGE user_id`）；
--   · `created_at` 两端同为 `datetime(6)` / `precision: 6`；
--   · **任何列都不写 COMMENT**（entity 无 `comment:` ⇒ 写了会在首启被 synchronize 抹成 `CHANGE`）。
--
-- 可重复执行：全部经 information_schema 判存在后 PREPARE/EXECUTE（同 0014/0026/0033 既有写法）。
-- 执行责任：本文件由部署角色在发布窗口对 local 库执行（prod 为 synchronize:false，DDL 只有本文件作数）。

-- ① 批次身份表（engine / charset 与 `0032` 的 ledger_entries 逐字同形：不显式写 COLLATE，
--    继承库默认 collation ⇒ 与现表必然一致；显式写死反而可能与库默认不符）
CREATE TABLE IF NOT EXISTS `ledger_batches` (
  `user_id`    VARCHAR(64) NOT NULL,
  `batch_id`   VARCHAR(36) NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`user_id`, `batch_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ②-a DROP 旧唯一索引（仅当它存在且确实是 UNIQUE）
SET @uniq_non_unique := (
  SELECT MAX(NON_UNIQUE)
    FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 'ledger_entries'
     AND INDEX_NAME = 'uniq_ledger_user_batch'
);
SET @ddl := IF(
  @uniq_non_unique = 0,
  'ALTER TABLE `ledger_entries` DROP INDEX `uniq_ledger_user_batch`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ②-b CREATE 新普通索引（仅当它不存在）
SET @idx_exists := (
  SELECT COUNT(*)
    FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 'ledger_entries'
     AND INDEX_NAME = 'idx_ledger_user_batch'
);
SET @ddl := IF(
  @idx_exists = 0,
  'ALTER TABLE `ledger_entries` ADD INDEX `idx_ledger_user_batch` (`user_id`,`batch_id`)',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 执行后自检（人工核对，不入迁移）：
--   SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME FROM information_schema.STATISTICS
--    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ledger_entries'
--      AND INDEX_NAME IN ('uniq_ledger_user_batch','idx_ledger_user_batch');
--   期望：(user_id,batch_id) 上**恰 1 条**索引且 NON_UNIQUE=1；出现 2 条即 FAIL。
