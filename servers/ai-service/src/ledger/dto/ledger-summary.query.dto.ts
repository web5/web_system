import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  Max,
  Min,
  Validate,
  ValidatorConstraint,
  ValidatorConstraintInterface,
  ValidationArguments,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  LEDGER_CLIENT_TS_MIN_MS,
  LEDGER_CLIENT_TS_MAX_MS,
} from './normalize-ledger.dto';
import { LEDGER_GROUP_BYS, type LedgerGroupBy } from './create-ledger-entry.dto';

/**
 * `fromMs ≤ toMs` 类级自定义校验（`296` §4.3 / §6.2）
 *
 * 为什么类级：`fromMs` / `toMs` 两个字段的**相对关系**不是单字段 `@Min/@Max` 能表达的，
 * 用 `@Validate` 挂在类上；任一字段缺失时返回 true（交给各自的 `@IsInt` / 必填约束报错），
 * 避免同一请求产生重复且互相矛盾的 400 文案。
 */
@ValidatorConstraint({ name: 'ledgerSummaryRange', async: false })
export class LedgerSummaryRange implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    const o = args.object as LedgerSummaryQueryDto;
    if (typeof o.fromMs !== 'number' || typeof o.toMs !== 'number') return true;
    return o.fromMs <= o.toMs;
  }
  defaultMessage(): string {
    return 'fromMs 必须 ≤ toMs（时间范围非法）';
  }
}

/**
 * `GET /ai/ledger/summary` 查询 DTO（`296` §4.3）
 *
 * fromMs / toMs 必填且毫秒量级、fromMs ≤ toMs；groupBy=category|period；tzOffsetMin 默认 480。
 */
export class LedgerSummaryQueryDto {
  @ApiProperty({ description: '起始时间 UTC epoch 毫秒（含）', example: 1796535871000 })
  @Type(() => Number)
  @IsInt({ message: 'fromMs 必须是毫秒级 UTC epoch 整数' })
  @Min(LEDGER_CLIENT_TS_MIN_MS)
  @Max(LEDGER_CLIENT_TS_MAX_MS)
  fromMs: number;

  @ApiProperty({ description: '结束时间 UTC epoch 毫秒（含）', example: 1796622271000 })
  @Type(() => Number)
  @IsInt({ message: 'toMs 必须是毫秒级 UTC epoch 整数' })
  @Min(LEDGER_CLIENT_TS_MIN_MS)
  @Max(LEDGER_CLIENT_TS_MAX_MS)
  // 跨字段约束挂在 toMs 上：constraint 内部读 args.object 同时取 fromMs/toMs，等价于类级校验
  // （class-validator 0.14 的 @Validate 是 PropertyDecorator，不能直接挂类上）
  @Validate(LedgerSummaryRange)
  toMs: number;

  @ApiPropertyOptional({ enum: LEDGER_GROUP_BYS, description: '聚合维度：category | period', example: 'category' })
  @IsOptional()
  @IsEnum(LEDGER_GROUP_BYS)
  groupBy: LedgerGroupBy = 'category';

  @ApiPropertyOptional({ description: '时区偏移分钟数（period 分桶用）', example: 480 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(-720)
  @Max(840)
  tzOffsetMin = 480;
}
