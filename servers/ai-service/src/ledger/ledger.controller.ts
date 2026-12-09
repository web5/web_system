import {
  ArgumentsHost,
  Body,
  Catch,
  Controller,
  ExceptionFilter,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  MethodNotAllowedException,
  Post,
  Query,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { LedgerService } from './ledger.service';
import { NormalizeLedgerDto } from './dto/normalize-ledger.dto';
import { CreateLedgerEntryDto } from './dto/create-ledger-entry.dto';
import { ListEntriesQueryDto } from './dto/list-entries.query.dto';
import { LedgerSummaryQueryDto } from './dto/ledger-summary.query.dto';
import { BatchCreateLedgerEntriesDto } from './dto/batch-create-ledger-entries.dto';
import { LedgerNormalizeError } from './ledger-normalize';
import {
  LEDGER_ERROR_HTTP_STATUS,
  LEDGER_ERROR_MESSAGES,
  LedgerAmountOverflowError,
  LedgerBatchConflictError,
  LedgerBatchInvalidError,
  LedgerFieldTooLongError,
} from './ledger-errors';

// 码表定义已抽到 `./ledger-errors`（纯数据、可被单测直接消费）；此处 re-export 保持对外可发现性
export { LEDGER_ERROR_HTTP_STATUS, LEDGER_ERROR_MESSAGES };

/**
 * 为什么不用 `throw new BadRequestException`：全局过滤器
 * `common/filters/unified-exception.filter.ts:59` 把**任何**异常都写成
 * `response.status(HttpStatus.OK)` —— 抛异常只能得到 **HTTP 200 + code 4000**，
 * 满足不了 M56「必须 4xx」的验收。故这里显式 `res.status(...)` 后返回统一体。
 */

/**
 * 本控制器专用的异常过滤器（**路由级**，不碰全局）
 *
 * 为什么需要：全局 `UnifiedExceptionFilter` 把所有异常都写成 **HTTP 200 + code**，
 * 于是「DTO 校验失败」「缺 token」「方法不允许」在本 route 上都会变成 200，
 * 与 `11` M56 的「必须 4xx」以及本单 S4 判据（401 / 405）冲突。
 *
 * 作用面严格限定：只 `@UseFilters` 在 `LedgerController` 上，**其它服务/接口零影响**。
 * 响应体仍是仓内统一形状 `{ code, message, data }`，只是 HTTP 状态改成真值。
 */
@Catch()
export class LedgerHttpStatusFilter implements ExceptionFilter {
  private readonly logger = new Logger(LedgerHttpStatusFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const resp = exception.getResponse();
      const raw =
        typeof resp === 'string'
          ? resp
          : ((resp as { message?: string | string[] }).message ?? exception.message);
      const message = Array.isArray(raw) ? raw.join('；') : raw;
      const bizCode =
        status === HttpStatus.BAD_REQUEST
          ? 4000
          : status === HttpStatus.UNAUTHORIZED
            ? 4010
            : status === HttpStatus.NOT_FOUND
              ? 4040
              : status === HttpStatus.METHOD_NOT_ALLOWED
                ? 4050
                : status === HttpStatus.CONFLICT
                  ? 4090
                  : 5000;
      this.logger.warn(`normalize 链路异常 → HTTP ${status} / code ${bizCode}：${message}`);
      res.status(status).json({ code: bizCode, message, data: null });
      return;
    }

    // 非 HttpException 才可能是真故障 → 500（不吞细节，但生产不泄露内部信息）
    const message =
      exception instanceof Error ? exception.message : '服务器开小差了，请稍后重试';
    this.logger.error(
      `normalize 未捕获异常：${message}`,
      exception instanceof Error ? exception.stack : undefined,
    );
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      code: 5000,
      message: process.env.NODE_ENV === 'production' ? '服务器开小差了，请稍后重试' : message,
      data: null,
    });
  }
}

/**
 * 记账 M0 · 归一化接口
 *
 * 🔴 路由必须是 `ai/ledger`（⇒ 端侧 `/api/ai/ledger/normalize`）：
 *   网关 `proxy.controller.ts:439-443` 已把 `/api/ai/*` 整体转发到 ai-service，
 *   写成 `/api/ledger` 会落到网关的 404 兜底（`11` M11 / M20）。**网关零改动**。
 *
 * 鉴权：`AuthGuard` 调 auth-service `/auth/verify`，把用户放进 `request.user`。
 * M0 **不落库**（`11` §6 / `78` §2.5），故 `user.id` 只用于日志，不参与业务。
 */
@ApiTags('记账（语音记账 M0）')
@ApiBearerAuth()
@Controller('ai/ledger')
@UseGuards(AuthGuard)
@UseFilters(LedgerHttpStatusFilter)
export class LedgerController {
  private readonly logger = new Logger(LedgerController.name);

  constructor(private readonly ledgerService: LedgerService) {}

  /**
   * `GET /ai/ledger/normalize` —— 显式 405
   *
   * 存在理由：① HTTP 语义正确（路径存在、只允许 POST）；② S4 判据要求「非 404 才算路由通」。
   * 若无此 handler，Nest 对「方法不匹配」回落 404，会被误判成「路由写错」。
   */
  @Get('normalize')
  @ApiOperation({ summary: '（占位）方法不允许 —— 归一化只接受 POST' })
  notAllowedGet(): never {
    throw new MethodNotAllowedException('normalize 只接受 POST');
  }

  @Post('normalize')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'agent final JSON → 归一化 LedgerDraft（纯计算，不落库）',
    description:
      '响应 `data = { draft, warnings }`（`78` §2.4）。拒收走 400：amount_missing / direction_missing / agent_json_invalid / entries_empty。',
  })
  @ApiResponse({ status: 200, description: '归一化成功，code=0' })
  @ApiResponse({ status: 400, description: '契约级拒收（M56 / M72 / 非法 final 原文）' })
  async normalize(
    @Body() dto: NormalizeLedgerDto,
    @Req() req: Request & { user?: { id?: string | number; username?: string } },
    @Res({ passthrough: true }) res: Response,
  ) {
    try {
      const result = await this.ledgerService.normalize(dto, String(req.user?.id ?? ''));
      return { code: 0, message: 'success', data: result };
    } catch (error) {
      if (error instanceof LedgerNormalizeError) {
        const status = LEDGER_ERROR_HTTP_STATUS[error.code];
        const message = LEDGER_ERROR_MESSAGES[error.code];
        this.logger.warn(`normalize 拒收 ${error.code} → HTTP ${status}（user=${req.user?.id ?? '-'}）`);
        res.status(status);
        // 与统一响应体同构；`reason` 是机器可读码（端侧按码表映射文案，M56/M72 需要区分）
        return { code: status * 10, message, data: { reason: error.code } };
      }
      throw error;
    }
  }

  // ═══════════════════ S3 · 后台记账三接口（296 §4.1–§4.3）═══════════════════
  // 复用类级 @UseGuards(AuthGuard) + @UseFilters(LedgerHttpStatusFilter)：
  //   无 token → 401/code4010；DTO 校验失败 → 400/code4000；DB 异常 → 500/code5000。
  // 用户归属一律 req.user.id —— body/query 不含 userId 字段（DTO whitelist 也会拒脏字段）。

  /** `POST /ai/ledger/entries` —— 写一笔（clientId 幂等） */
  @Post('entries')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '写一笔账目（归一化后的字段；clientId 幂等）' })
  @ApiResponse({ status: 200, description: '写入成功，code=0；data.idempotentHit 标识是否幂等重传' })
  @ApiResponse({ status: 400, description: 'DTO 校验失败 / clientTs 非毫秒 / 非法 clientId / 金额越界' })
  async createEntry(
    @Body() dto: CreateLedgerEntryDto,
    @Req() req: Request & { user?: { id?: string | number; username?: string } },
    @Res({ passthrough: true }) res: Response,
  ) {
    const userId = String(req.user?.id ?? '');
    try {
      const data = await this.ledgerService.create(dto, userId);
      return { code: 0, message: 'success', data };
    } catch (error) {
      // D-4：DB 数值越界 → 400 + 固定文案（绝不透 `Out of range value for column …` 原文）
      if (error instanceof LedgerAmountOverflowError) {
        this.logger.warn(`entries 金额越界 → HTTP 400 / code4000（user=${req.user?.id ?? '-'}）`);
        res.status(HttpStatus.BAD_REQUEST);
        return {
          code: 4000,
          message: error.message,
          data: { reason: 'amount_out_of_range' },
        };
      }
      // `339`：DB 1406 字符串超长 → 400 + 固定文案（绝不透 `Data too long for column …` 原文）
      if (error instanceof LedgerFieldTooLongError) {
        this.logger.warn(`entries 字段超长 → HTTP 400 / code4000（user=${req.user?.id ?? '-'}）`);
        res.status(HttpStatus.BAD_REQUEST);
        return {
          code: 4000,
          message: error.message,
          data: { reason: 'field_too_long' },
        };
      }
      throw error;
    }
  }

  /**
   * `POST /ai/ledger/entries/batch` —— 写一批（303 §6.1 / V16）
   *
   * 静态子路径，与 `entries`/`summary`/`normalize` 并列，无 `:param` 抢匹配。
   * 复用类级 `@UseGuards(AuthGuard)`（无 token → 401/code4010）。
   * 整批失败由 `LedgerBatchInvalidError` 映射为真 HTTP 400 + code4000 + data.failedIndexes。
   */
  @Post('entries/batch')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '批量写账目（1..5 笔事务、批次幂等、整批回滚）' })
  @ApiResponse({ status: 200, description: '整批写入成功或幂等命中，code=0' })
  @ApiResponse({ status: 400, description: '某项字段不合法 → 整批不记，data.failedIndexes 给出下标' })
  @ApiResponse({ status: 409, description: '并发同批且无法判定归属 → 整批不记，code4090（可重试）' })
  async createBatch(
    @Body() dto: BatchCreateLedgerEntriesDto,
    @Req() req: Request & { user?: { id?: string | number; username?: string } },
    @Res({ passthrough: true }) res: Response,
  ) {
    const userId = String(req.user?.id ?? '');
    try {
      const data = await this.ledgerService.createBatch(dto, userId);
      return { code: 0, message: 'success', data };
    } catch (error) {
      if (error instanceof LedgerBatchInvalidError) {
        this.logger.warn(
          `entries.batch 整批拒收 → HTTP 400 / code4000：${error.message}（user=${req.user?.id ?? '-'}）`,
        );
        res.status(HttpStatus.BAD_REQUEST);
        return { code: 4000, message: error.message, data: { failedIndexes: error.failedIndexes } };
      }
      // D-4：金额越界 → 400（文案固定，不透 DB 原文/列名）
      if (error instanceof LedgerAmountOverflowError) {
        this.logger.warn(`entries.batch 金额越界 → HTTP 400 / code4000（user=${req.user?.id ?? '-'}）`);
        res.status(HttpStatus.BAD_REQUEST);
        return {
          code: 4000,
          message: error.message,
          data: { reason: 'amount_out_of_range' },
        };
      }
      // `339`：DB 1406 字符串超长 → 400 + 固定文案（事务已在 service 内整批 rollback）
      if (error instanceof LedgerFieldTooLongError) {
        this.logger.warn(`entries.batch 字段超长 → HTTP 400 / code4000（user=${req.user?.id ?? '-'}）`);
        res.status(HttpStatus.BAD_REQUEST);
        return {
          code: 4000,
          message: error.message,
          data: { reason: 'field_too_long' },
        };
      }
      // D-9：并发同批无法判定归属 → 409（文案固定，不透表名/索引名/clientId）
      if (error instanceof LedgerBatchConflictError) {
        this.logger.warn(`entries.batch 并发冲突 → HTTP 409 / code4090（user=${req.user?.id ?? '-'}）`);
        res.status(HttpStatus.CONFLICT);
        return { code: 4090, message: error.message, data: null };
      }
      throw error;
    }
  }

  /** `GET /ai/ledger/entries` —— 查列表（强制当前用户 + 未软删，raw_text 不出参） */
  @Get('entries')
  @ApiOperation({ summary: '查账目列表（按用户归属；支持时间窗/类目/方向过滤 + 分页）' })
  @ApiResponse({ status: 200, description: '查询成功，data={items,total,limit,offset}' })
  async listEntries(
    @Query() query: ListEntriesQueryDto,
    @Req() req: Request & { user?: { id?: string | number; username?: string } },
  ) {
    const userId = String(req.user?.id ?? '');
    const data = await this.ledgerService.list(query, userId);
    return { code: 0, message: 'success', data };
  }

  /** `GET /ai/ledger/summary` —— 聚合（category | period，只返回有数据的桶） */
  @Get('summary')
  @ApiOperation({ summary: '账目汇总（SUM(amount_cents)+COUNT(*)，按 category/period 分组）' })
  @ApiResponse({ status: 200, description: '汇总成功，data={groupBy,fromMs,toMs,totalCents,count,buckets}' })
  async summary(
    @Query() query: LedgerSummaryQueryDto,
    @Req() req: Request & { user?: { id?: string | number; username?: string } },
  ) {
    const userId = String(req.user?.id ?? '');
    const data = await this.ledgerService.summary(query, userId);
    return { code: 0, message: 'success', data };
  }
}
