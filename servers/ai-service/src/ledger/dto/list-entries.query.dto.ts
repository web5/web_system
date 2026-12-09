import { Type } from 'class-transformer';
import { IsEnum, IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  LEDGER_DIRECTIONS,
  LEDGER_CLIENT_TS_MIN_MS,
  LEDGER_CLIENT_TS_MAX_MS,
  type LedgerDirectionValue,
} from './normalize-ledger.dto';
import { LEDGER_CATEGORY_CODES, type CategoryCode } from './create-ledger-entry.dto';

/**
 * `GET /ai/ledger/entries` 查询 DTO（`296` §4.2 / §6.2）
 *
 * 全部可选；时间参数复用毫秒量级校验；`limit` 默认 20、上限 100；`offset` 默认 0。
 * `raw_text` 不进列表出参（由 service select 控制，非本 DTO 职责）。
 */
export class ListEntriesQueryDto {
  @ApiPropertyOptional({ description: '起始时间 UTC epoch 毫秒（含）', example: 1796535871000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(LEDGER_CLIENT_TS_MIN_MS)
  @Max(LEDGER_CLIENT_TS_MAX_MS)
  fromMs?: number;

  @ApiPropertyOptional({ description: '结束时间 UTC epoch 毫秒（含）', example: 1796622271000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(LEDGER_CLIENT_TS_MIN_MS)
  @Max(LEDGER_CLIENT_TS_MAX_MS)
  toMs?: number;

  @ApiPropertyOptional({ enum: LEDGER_CATEGORY_CODES, description: '按类目过滤' })
  @IsOptional()
  @IsIn(LEDGER_CATEGORY_CODES)
  categoryCode?: CategoryCode;

  @ApiPropertyOptional({ enum: LEDGER_DIRECTIONS, description: '按收支方向过滤' })
  @IsOptional()
  @IsEnum(LEDGER_DIRECTIONS)
  direction?: LedgerDirectionValue;

  @ApiPropertyOptional({ description: '每页条数（默认 20，上限 100）', example: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 20;

  @ApiPropertyOptional({ description: '偏移量（默认 0）', example: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset = 0;
}
