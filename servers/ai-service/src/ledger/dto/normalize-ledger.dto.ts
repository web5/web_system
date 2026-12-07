import { Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * 记账 M0 · `POST /api/ai/ledger/normalize` 请求 DTO
 *
 * 契约真源：`78-M0契约实施方案-2026-11-30.md` §2.3（请求）/ §2.4（响应）；
 * 语义真源：`11` §0.1 M43 / M56 / M72。
 *
 * 🔴 必须是真正的 class，不能抄 `asr.controller.ts` 的 `interface`：
 *    `main.ts:29-35` 全局 `ValidationPipe({ whitelist:true, transform:true, forbidNonWhitelisted:true })`
 *    —— `interface` 无运行时元数据，校验会被整段跳过；且 `forbidNonWhitelisted` 下
 *    **DTO 未声明的字段一律 400**，所以这里的字段名必须与端侧逐字一致（`78` §2.2 N2）。
 */

/** `11` M43：`direction` 值域（**不含** null —— null 的合法性由 intent 决定，见 M72） */
export const LEDGER_DIRECTIONS = ['expense', 'income'] as const;
export type LedgerDirectionValue = (typeof LEDGER_DIRECTIONS)[number];

/**
 * 请求体（`78` §2.3）
 *
 * `agentJson` 收的是 **agent `final` 的原文字符串**，不是已解析对象 ——
 * 模型常带 ```json 围栏/前后杂字，归一化第 1 步就是「取首个 `{` 到末个 `}`」（`11` §4 步骤 1）。
 * 若端侧先 `JSON.parse` 再传，解析失败会在端侧炸、服务端拿不到原文、无法兜底。
 */
export class NormalizeLedgerDto {
  @ApiProperty({
    description: 'agent 的 final 原文（字符串，不是对象；允许 ```json 围栏与前后杂字）',
    example: '{"intent":"record","entries":[{"direction":"expense","amount_cents":3500}]}',
  })
  @IsString({ message: 'agentJson 必须是字符串（agent final 原文）' })
  @IsNotEmpty({ message: 'agentJson 不能为空' })
  agentJson: string;

  /**
   * ASR 原文（`78` §2.3 标为必填，用于 §4 步骤 4「交叉核对」量级）。
   *
   * ⚠️ 本 DTO 放宽为**可选**，理由：`forbidNonWhitelisted:true` 下若声明为必填，
   * 未提供原文的调用（含 S5 联调请求）会被 400 打回；声明为可选则两种端侧形态都能收。
   * 端侧仍**应**按 `78` §2.3 传，缺失只影响量级核对告警，不影响其余归一化。
   */
  @ApiPropertyOptional({ description: 'ASR 原文（用于量级交叉核对；缺失不阻断）' })
  @IsOptional()
  @IsString({ message: 'rawText 必须是字符串' })
  rawText?: string;

  @ApiProperty({
    description: '端侧按下录音的 UTC epoch ms（跨零点基准，也是唯一的「现在」）',
    example: 1796020800000,
  })
  @IsInt({ message: 'clientTs 必须是整数（UTC epoch ms）' })
  @Min(0, { message: 'clientTs 必须是合法 epoch ms' })
  clientTs: number;

  /** 时区偏移（分钟），默认 480（Asia/Shanghai，`11` 默认值）；端侧一般不必传 */
  @ApiPropertyOptional({ description: '时区偏移分钟数，默认 480', example: 480 })
  @IsOptional()
  @IsInt({ message: 'tzOffsetMin 必须是整数' })
  @Min(-720)
  @Max(840)
  tzOffsetMin?: number;
}

/**
 * 已解析的 `entries[]` 单笔（第二道校验：**值域**）
 *
 * 只校验「值域」，不校验「null 能不能用」——后者依赖父级 `intent`（M72），
 * class-validator 在条目上拿不到父级，故留给 service 的 intent 级前置校验。
 */
export class LedgerAgentEntryDto {
  /**
   * `11` M43：值域 `expense | income | null`。
   * `null` 合法但**只在 `intent=clarify` 放行**（M72）；这里放过 null，
   * 脏值（如 `"支出"` / `"out"` / `1`）由 `@IsEnum` 拦成 400。
   */
  @ApiPropertyOptional({ enum: LEDGER_DIRECTIONS, nullable: true })
  @ValidateIf((o: LedgerAgentEntryDto) => o.direction !== null && o.direction !== undefined)
  @IsEnum(LEDGER_DIRECTIONS, { message: 'direction 只能是 expense / income，或 clarify 下的 null' })
  direction?: LedgerDirectionValue | null;

  @ApiPropertyOptional({ description: '金额（整数分）；null 合法性按 M25/M56 在 service 判' })
  @IsOptional()
  amount_cents?: number | null;

  @ApiPropertyOptional({ description: '类目码（白名单外由 service 回落 other）' })
  @IsOptional()
  category_code?: string | null;

  @ApiPropertyOptional({ description: '日期原词（M75 阶梯解析）' })
  @IsOptional()
  date_raw?: string | null;

  @ApiPropertyOptional({ description: '日期精度（端侧不参与判定，仅回显）' })
  @IsOptional()
  date_precision?: string | null;

  @ApiPropertyOptional({ description: '时间原词' })
  @IsOptional()
  time_raw?: string | null;

  @ApiPropertyOptional({ description: '备注' })
  @IsOptional()
  note?: string | null;

  @ApiPropertyOptional({ description: '模型置信度 0..1' })
  @IsOptional()
  confidence?: number | null;
}

/** 已解析的 agent payload（`78` §2.3 的 `agentJson` 解析结果） */
export class LedgerAgentPayloadDto {
  /**
   * 不写 `@IsEnum`：`78` §2.4 明确「白名单外 → 按 clarify 处理并加 `warning:intent_invalid`」，
   * 属**降级**而非拒收，硬拒会与契约冲突。白名单判定在 `normalizeLedger` 内。
   */
  @ApiPropertyOptional({ description: '意图（白名单外由 service 降级 clarify + warning）' })
  @IsOptional()
  @IsString()
  intent?: string;

  @ApiPropertyOptional({ type: [LedgerAgentEntryDto] })
  @IsOptional()
  @IsArray({ message: 'entries 必须是数组' })
  @ValidateNested({ each: true })
  @Type(() => LedgerAgentEntryDto)
  entries?: LedgerAgentEntryDto[];

  @ApiPropertyOptional({ description: 'clarify 的追问话术' })
  @IsOptional()
  @IsString()
  question?: string;

  @ApiPropertyOptional({ description: 'query 的时间范围原词' })
  @IsOptional()
  @IsString()
  query_range?: string;

  @ApiPropertyOptional({ description: '整句置信度 0..1' })
  @IsOptional()
  confidence?: number;
}
