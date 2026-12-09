import { ArrayMaxSize, ArrayMinSize, IsArray, IsUUID } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { CreateLedgerEntryDto } from './create-ledger-entry.dto';

/** 303 §6.1：一次批量最多 5 笔（旧稿 S5 上限，端侧前置拦截分两次） */
export const LEDGER_BATCH_MAX_ENTRIES = 5;

/**
 * 批量落库 DTO（303 §6.1 / G1 §6 冻结）
 *
 * 🔴 新增静态子路径 `entries/batch` 的 body，**不改单笔** `CreateLedgerEntryDto` 契约（299 V5–V8 零回归）。
 * 🔴 `batchId`（uuid v4）= 批次幂等键；`entries` 逐笔复用单笔 DTO 校验。
 * 🔴 刻意**不在 DTO 层用 `@ValidateNested`**：那样全局 ValidationPipe 会把「第 N 笔非法」折叠成
 *    一个笼统 400，拿不到 `failedIndexes`。逐笔校验在 `LedgerService.createBatch` 内执行，
 *    按笔收集失败下标 → 返回 `{code:4000, data:{failedIndexes}}`（303 §6.4 / V16）。
 */
export class BatchCreateLedgerEntriesDto {
  @ApiProperty({
    description: '批次幂等键（uuid v4）；同 userId+batchId 重传返回既有批次结果',
    example: 'bbbbbbbb-3b4d-4f80-9a1e-2c3d4e5f6071',
  })
  @IsUUID('4', { message: 'batchId 必须是 uuid v4' })
  batchId: string;

  @ApiProperty({
    type: () => [CreateLedgerEntryDto],
    description: `本批账目，1..${LEDGER_BATCH_MAX_ENTRIES} 笔；逐笔复用单笔 DTO 校验`,
  })
  @IsArray({ message: 'entries 必须是数组' })
  @ArrayMinSize(1, { message: 'entries 至少 1 笔' })
  @ArrayMaxSize(LEDGER_BATCH_MAX_ENTRIES, { message: 'entries 最多 5 笔，请分两次提交' })
  entries: CreateLedgerEntryDto[];
}

/** 成功响应 data（303 §6.1：id 按 bigint 序列化为 string） */
export interface BatchCreateResult {
  /**
   * 命中批次的真实 `batch_id`。
   * 🔴 `hitBy='client'` 时是**既有行**的值（存量行 `batch_id` 为 NULL ⇒ 回 `null`），
   *    不是本次请求的 batchId —— 响应不宣称一个从未落库的批次。
   */
  batchId: string | null;
  ids: string[];
  clientIds: string[];
  idempotentHit: boolean;
  createdAt: Date;
  /** 幂等命中的来源（新增出参字段，既有字段名/顺序不变）；`idempotentHit=false` 时为 `null` */
  hitBy: 'batch' | 'client' | null;
}
