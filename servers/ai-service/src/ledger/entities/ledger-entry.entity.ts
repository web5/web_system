import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import {
  LEDGER_DIRECTIONS,
  type LedgerDirectionValue,
} from '../dto/normalize-ledger.dto';
import {
  LEDGER_ASR_CHANNELS,
  LEDGER_CATEGORY_CODES,
  LEDGER_PARSE_PATHS,
  LEDGER_SOURCES,
  type LedgerAsrChannelValue,
  type LedgerParsePathValue,
  type LedgerSourceValue,
} from '../dto/create-ledger-entry.dto';
import type { CategoryCode } from '../ledger-normalize';
import { LEDGER_COLUMN_LENGTH } from '../ledger-field-limits';

/**
 * `ledger_entries` 实体 —— 逐列镜像 `migrations/0032_ledger_entries.sql`（67 行 / md5 `69ebfa20…`）
 *
 * 🔴 列名映射：entity 写 camelCase，`app.module.ts:61` 的 `SnakeNamingStrategy` 自动转 snake
 *    （occurredAtMs→occurred_at_ms / clientId→client_id / …），与 0032:29-33 注释逐字对齐。
 * 🔴 direction 可空列 + 表级 `@Check`（0032:18-24 / M72）：禁静默默认方向。ENUM NOT NULL 不写
 *    DEFAULT 会被 MySQL 隐式取首值 expense，故用「可空 + CHECK IS NOT NULL」真拦（漏传→NULL→CHECK 拒 3819）。
 * 🔴 DDL 真源仍是 0032；本地 synchronize=true 下 entity 必须与之一致，否则本地启动会试图自动对齐表结构。
 */
@Entity('ledger_entries')
@Index('uniq_ledger_user_client', ['userId', 'clientId'], { unique: true })
@Index('idx_ledger_user_batch', ['userId', 'batchId'])
@Index('idx_ledger_user_time', ['userId', 'occurredAtMs'])
@Index('idx_ledger_user_cat', ['userId', 'direction', 'categoryCode'])
@Check('chk_ledger_direction_not_null', '`direction` IS NOT NULL')
export class LedgerEntry {
  @PrimaryGeneratedColumn({ type: 'bigint', unsigned: true })
  id: number;

  @Column({ type: 'varchar', length: 64, name: 'user_id' })
  userId: string;

  @Column({ type: 'varchar', length: 64, name: 'client_id' })
  clientId: string;

  /**
   * 批次幂等键（uuid v4，`migrations/0033_ledger_entries_batch_id.sql`）。
   * - 批量接口写入 `dto.batchId`；单笔接口写 NULL。
   * - `idx_ledger_user_batch`（**非唯一**）仅为 `findByBatchId` 回读加速；批次唯一性在
   *   `ledger_batches` 的 PK `(user_id, batch_id)`（`migrations/0034_ledger_batches_and_index_downgrade.sql`）。
   *   ⚠️ 此处**不得**恢复 `unique: true`：一行批次 = N 行明细，行上唯一会让第 2 行必 1062（P0-1）。
   * - **不进列表出参**（`list()` 的 select 白名单不含本列）。
   */
  @Column({ type: 'varchar', length: 36, nullable: true, name: 'batch_id' })
  batchId: string | null;

  /** M72：可空列 + 表级 CHECK 真拦（不是 NOT NULL + 隐式默认） */
  @Column({ type: 'enum', enum: LEDGER_DIRECTIONS, nullable: true })
  direction: LedgerDirectionValue | null;

  @Column({ type: 'int', unsigned: true, name: 'amount_cents' })
  amountCents: number;

  @Column({ type: 'varchar', length: 16, default: 'other', name: 'category_code' })
  categoryCode: CategoryCode;

  // 列宽 60 = DDL 余量；**业务上限 30 在 DTO**（`LEDGER_FIELD_MAX.note`，`337` 产品口径）。
  // 两者同源于 `ledger-field-limits.ts`，本行不再写裸数字。
  @Column({ type: 'varchar', length: LEDGER_COLUMN_LENGTH.note, default: '' })
  note: string;

  @Column({ type: 'bigint', name: 'occurred_at_ms' })
  occurredAtMs: number;

  @Column({ type: 'smallint', default: 480, name: 'tz_offset_min' })
  tzOffsetMin: number;

  // P2-1 订正：列 default 严格镜像 0032:50（source DEFAULT 'voice'）。
  // 业务层默认 manual 在 DTO（create-ledger-entry.dto.ts），create 逐字段显式赋值，不受列 default 影响。
  @Column({ type: 'enum', enum: LEDGER_SOURCES, default: 'voice' })
  source: LedgerSourceValue;

  // P2-1 订正：列 default 严格镜像 0032:51（parse_path DEFAULT 'manual'）。
  // 业务层默认 rule 在 DTO，同上不受影响。
  @Column({ type: 'enum', enum: LEDGER_PARSE_PATHS, default: 'manual', name: 'parse_path' })
  parsePath: LedgerParsePathValue;

  @Column({ type: 'enum', enum: LEDGER_ASR_CHANNELS, default: 'none', name: 'asr_channel' })
  asrChannel: LedgerAsrChannelValue;

  /** M12 宽度=255；仅纠错调优，不进列表出参 */
  @Column({ type: 'varchar', length: LEDGER_COLUMN_LENGTH.rawText, default: '', name: 'raw_text' })
  rawText: string;

  /** M12：float 非 DECIMAL（mysql2 下 DECIMAL 会被读成 string，比对静默错） */
  @Column({ type: 'float', nullable: true, name: 'agent_confidence' })
  agentConfidence: number | null;

  @Column({ type: 'bigint', nullable: true, name: 'client_ts' })
  clientTs: number | null;

  @Column({ type: 'varchar', length: LEDGER_COLUMN_LENGTH.modelId, default: '', name: 'model_id' })
  modelId: string;

  @Column({ type: 'tinyint', width: 1, default: 0, name: 'fallback_used' })
  fallbackUsed: number;

  @Column({ type: 'varchar', length: LEDGER_COLUMN_LENGTH.agentDefId, default: '', name: 'agent_def_id' })
  agentDefId: string;

  @CreateDateColumn({ type: 'datetime', precision: 6, name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'datetime', precision: 6, name: 'updated_at' })
  updatedAt: Date;

  /** 软删；所有查询强制 `IS NULL`。本单不提供 DELETE 接口（NG6），列保留供未来软删。 */
  @Column({ type: 'datetime', precision: 6, nullable: true, name: 'deleted_at' })
  deletedAt: Date | null;
}

/** 供 service/repository 形状测试断言的列名集合（与 0032 二十列逐字对齐） */
export const LEDGER_ENTRY_COLUMNS = [
  'id',
  'user_id',
  'client_id',
  'batch_id',
  'direction',
  'amount_cents',
  'category_code',
  'note',
  'occurred_at_ms',
  'tz_offset_min',
  'source',
  'parse_path',
  'asr_channel',
  'raw_text',
  'agent_confidence',
  'client_ts',
  'model_id',
  'fallback_used',
  'agent_def_id',
  'created_at',
  'updated_at',
  'deleted_at',
] as const;

/** 列表出参禁列（0032:53 注释：raw_text 不进列表出参） */
export const LEDGER_LIST_EXCLUDED_COLUMNS = ['raw_text', 'deleted_at'] as const;
