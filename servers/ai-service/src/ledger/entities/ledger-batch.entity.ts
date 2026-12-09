import { CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/**
 * `ledger_batches` 实体 —— 批次身份表（`migrations/0034_ledger_batches_and_index_downgrade.sql`）
 *
 * 🔴 唯一性载体：PK `(user_id, batch_id)` 是「批次级唯一」的**唯一** DB 事实。
 *    `ledger_entries.batch_id` 已降级为普通索引（一行批次 = 多行明细，关系上正确）。
 * 🔴 镜像纪律：下列类型 / 长度 / precision 必须与 0034 的 DDL **逐字一致**，
 *    否则首启 synchronize 会下发 `CREATE TABLE` / `CHANGE`（`330` 附录 D.8 陷阱 1/2）。
 *    特别是 `@PrimaryColumn` **必须显式 `length`**（TypeORM 对 varchar 默认 255 ≠ 64 ⇒ 首启 `CHANGE user_id`）。
 * 🔴 不给任何列写 `comment:`：DDL 侧同样不写 COMMENT（`batch_id` 的 COMMENT 事故同族）。
 * 🔴 只写不读：服务层只在 `insertBatchTx` 事务内 `insert` 一行；
 *    幂等重放走 `findByBatchId`（查 `ledger_entries`），**不查本表** ⇒ 本表不是第二事实源。
 */
@Entity('ledger_batches')
export class LedgerBatch {
  @PrimaryColumn({ type: 'varchar', length: 64, name: 'user_id' })
  userId: string;

  @PrimaryColumn({ type: 'varchar', length: 36, name: 'batch_id' })
  batchId: string;

  @CreateDateColumn({ type: 'datetime', precision: 6, name: 'created_at' })
  createdAt: Date;
}
