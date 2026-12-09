import { Type } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  LEDGER_DIRECTIONS,
  LEDGER_CLIENT_TS_MIN_MS,
  LEDGER_CLIENT_TS_MAX_MS,
  type LedgerDirectionValue,
} from './normalize-ledger.dto';
import { CATEGORY_CODES, AMOUNT_MAX_CENTS, type CategoryCode } from '../ledger-normalize';
import { LEDGER_FIELD_MAX } from '../ledger-field-limits';

// re-export 供 list/summary query DTO 复用同一类目值域（单一真相源 = ledger-normalize.CATEGORY_CODES）
export type { CategoryCode };

/**
 * 后台记账写接口 DTO（`296` §6.2 / A1）
 *
 * 🔴 收**归一化后的字段**，不收 agentJson、不做服务端二次归一化 —— 端侧先 `/normalize`
 *    出卡面、用户确认后落库（`296` §10 A1 ①）。
 *
 * 🔴 时间字段复用 `LEDGER_CLIENT_TS_MIN_MS/MAX_MS`（`normalize-ledger.dto.ts:55-56`）的毫秒量级
 *    校验，**不另造秒值口径**（NG5）。文案与 `/normalize` 逐字一致，便于端侧统一提示。
 */
export const LEDGER_SOURCES = ['voice', 'manual'] as const;
export const LEDGER_PARSE_PATHS = ['rule', 'llm', 'manual'] as const;
export const LEDGER_ASR_CHANNELS = ['self', 'none'] as const;
export const LEDGER_GROUP_BYS = ['category', 'period'] as const;
export const LEDGER_CATEGORY_CODES = CATEGORY_CODES;

export type LedgerSourceValue = (typeof LEDGER_SOURCES)[number];
export type LedgerParsePathValue = (typeof LEDGER_PARSE_PATHS)[number];
export type LedgerAsrChannelValue = (typeof LEDGER_ASR_CHANNELS)[number];
export type LedgerGroupBy = (typeof LEDGER_GROUP_BYS)[number];

/** 与 `/normalize` 的 clientTs 校验文案逐字一致（296 §4.1 错误示例） */
const TS_MIN_MSG =
  'clientTs 必须是毫秒级 UTC epoch（≥ 1e12，即 2001-09-09 之后）；10 位 Unix 秒值会被拒绝';
const TS_MAX_MSG =
  'clientTs 必须是毫秒级 UTC epoch（≤ 4.1e12，即 2099-12-03 之前）；数量级过大，疑似单位错误';

export class CreateLedgerEntryDto {
  @ApiProperty({ description: '端侧幂等键（uuid v4）；落库 UNIQUE(user_id, client_id)', example: '9f1c2e7a-3b4d-4f80-9a1e-2c3d4e5f6071' })
  @IsUUID('4', { message: 'clientId 必须是 uuid v4' })
  clientId: string;

  @ApiProperty({ enum: LEDGER_DIRECTIONS, description: '收支方向（必填，禁静默默认）' })
  @IsEnum(LEDGER_DIRECTIONS, { message: 'direction 只能是 expense / income' })
  direction: LedgerDirectionValue;

  @ApiProperty({ description: `金额（整数分），0 合法，上限 ${AMOUNT_MAX_CENTS} 分（100 万元）`, example: 3500 })
  @Type(() => Number)
  @IsInt({ message: 'amountCents 必须是整数分' })
  @Min(0)
  // D-4：与 normalize 的档位上界同源（AMOUNT_MAX_CENTS），不另造常量副本 ——
  // 否则 2^32 一类的值会穿透到 INT UNSIGNED，由 MySQL 抛含列名的 Out of range 原文。
  @Max(AMOUNT_MAX_CENTS, { message: `amountCents 超出可记账范围（上限 ${AMOUNT_MAX_CENTS} 分，即 100 万元）` })
  amountCents: number;

  @ApiProperty({ description: '发生时间 UTC epoch 毫秒（基准=录音时刻）', example: 1796622271000 })
  @Type(() => Number)
  @IsInt({ message: 'occurredAtMs 必须是毫秒级 UTC epoch 整数' })
  @Min(LEDGER_CLIENT_TS_MIN_MS, { message: TS_MIN_MSG.replace('clientTs', 'occurredAtMs') })
  @Max(LEDGER_CLIENT_TS_MAX_MS, { message: TS_MAX_MSG.replace('clientTs', 'occurredAtMs') })
  occurredAtMs: number;

  @ApiProperty({ description: '端侧按下录音的 UTC epoch 毫秒（跨零点基准）', example: 1796622271000 })
  @Type(() => Number)
  @IsInt({ message: 'clientTs 必须是整数（UTC epoch ms）' })
  @Min(LEDGER_CLIENT_TS_MIN_MS, { message: TS_MIN_MSG })
  @Max(LEDGER_CLIENT_TS_MAX_MS, { message: TS_MAX_MSG })
  clientTs: number;

  @ApiPropertyOptional({
    description: `备注（≤${LEDGER_FIELD_MAX.note} 字；库留余量 VARCHAR(60)）`,
  })
  @IsOptional()
  @IsString()
  // D-4 同款处置推到字符串（`339`）：无上限时超长会穿到 varchar(60) 列，
  // MySQL 抛 1406 `Data too long for column 'note'`（含列名）→ 被全局过滤器透出成 5xx。
  // 上限取**产品口径 30 字**（`337`），不是列宽 60 —— 见 ledger-field-limits.ts 注释。
  @MaxLength(LEDGER_FIELD_MAX.note, {
    message: `note 最长 ${LEDGER_FIELD_MAX.note} 字`,
  })
  note = '';

  @ApiPropertyOptional({ description: '时区偏移分钟数', example: 480 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(-720)
  @Max(840)
  tzOffsetMin = 480;

  @ApiPropertyOptional({ enum: LEDGER_SOURCES, description: '录入方式（本期默认 manual）' })
  @IsOptional()
  @IsEnum(LEDGER_SOURCES)
  source: LedgerSourceValue = 'manual';

  @ApiPropertyOptional({ enum: LEDGER_PARSE_PATHS, description: '解析路径' })
  @IsOptional()
  @IsEnum(LEDGER_PARSE_PATHS)
  parsePath: LedgerParsePathValue = 'rule';

  @ApiPropertyOptional({ enum: LEDGER_ASR_CHANNELS, description: 'ASR 通道（本期默认 none）' })
  @IsOptional()
  @IsEnum(LEDGER_ASR_CHANNELS)
  asrChannel: LedgerAsrChannelValue = 'none';

  @ApiPropertyOptional({
    description: `ASR 原文（仅纠错调优，不进列表出参；≤${LEDGER_FIELD_MAX.rawText} 字符）`,
  })
  @IsOptional()
  @IsString()
  // `339`：无上限时超长穿到 varchar(255) → 1406 → 5xx + DB 原文；上限与列宽同源。
  @MaxLength(LEDGER_FIELD_MAX.rawText, {
    message: `rawText 最长 ${LEDGER_FIELD_MAX.rawText} 字符`,
  })
  rawText = '';

  @ApiPropertyOptional({ description: 'agent 自报置信度 0~1（float，非 DECIMAL）' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(1)
  agentConfidence?: number;

  @ApiPropertyOptional({ enum: LEDGER_CATEGORY_CODES, description: '类目码（白名单外由端侧/normalize 回落 other）' })
  @IsOptional()
  @IsIn(LEDGER_CATEGORY_CODES)
  categoryCode: CategoryCode = 'other';

  @ApiPropertyOptional({
    description: `配置模型裸名（配置值，非实跑值；≤${LEDGER_FIELD_MAX.modelId} 字符）`,
  })
  @IsOptional()
  @IsString()
  // `339`：上限与 `model_id` varchar(64) 列宽同源。
  @MaxLength(LEDGER_FIELD_MAX.modelId, {
    message: `modelId 最长 ${LEDGER_FIELD_MAX.modelId} 字符`,
  })
  modelId = '';

  @ApiPropertyOptional({ description: '1=实际回落 hy3（端侧上报，弱证据）' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1)
  fallbackUsed = 0;

  @ApiPropertyOptional({
    description: `agent 定义 id（固定 ledger；≤${LEDGER_FIELD_MAX.agentDefId} 字符）`,
  })
  @IsOptional()
  @IsString()
  // `339`：上限与 `agent_def_id` varchar(32) 列宽同源。
  @MaxLength(LEDGER_FIELD_MAX.agentDefId, {
    message: `agentDefId 最长 ${LEDGER_FIELD_MAX.agentDefId} 字符`,
  })
  agentDefId = 'ledger';
}
