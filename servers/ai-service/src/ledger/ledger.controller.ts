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
import { LedgerNormalizeError, type LedgerNormalizeErrorCode } from './ledger-normalize';

/**
 * C3 落点：`LedgerNormalizeError` 码 → HTTP 状态映射（**本单定义，需回写 `78` §2.4**）
 *
 * | 码 | 状态 | 依据 |
 * |---|---|---|
 * | `amount_missing` | **400** | `11` M56「record + amount_cents=null → 服务端拒收整条（4xx）」 |
 * | `direction_missing` | **400** | `11` M72「record ❌（与 amount_cents:null **同规则**）」 |
 * | `agent_json_invalid` | **400** | `11` §4 步骤 1（final 原文取不出 JSON，属客户端输入问题） |
 *
 * 🔴 **不发 5xx**：以上全部是「输入不合契约」，不是服务端故障；5xx 只留给真正的未捕获异常
 *    （由全局 `UnifiedExceptionFilter` 兜，与本映射无关）。
 * 🔴 为什么不用 `throw new BadRequestException`：全局过滤器
 *    `common/filters/unified-exception.filter.ts:59` 把**任何**异常都写成
 *    `response.status(HttpStatus.OK)` —— 抛异常只能得到 **HTTP 200 + code 4000**，
 *    满足不了 M56「必须 4xx」的验收。故这里显式 `res.status(...)` 后返回统一体。
 */
export const LEDGER_ERROR_HTTP_STATUS: Record<LedgerNormalizeErrorCode, number> = {
  amount_missing: HttpStatus.BAD_REQUEST,
  direction_missing: HttpStatus.BAD_REQUEST,
  agent_json_invalid: HttpStatus.BAD_REQUEST,
  entries_missing: HttpStatus.BAD_REQUEST,
};

/** 拒收文案（端侧可直接展示；`78` §2.4：warnings 不用于展示，故这里给的是人话） */
export const LEDGER_ERROR_MESSAGES: Record<LedgerNormalizeErrorCode, string> = {
  amount_missing: '这笔没说金额，请再说一次',
  direction_missing: '这笔没说是收入还是支出，请再说一次',
  agent_json_invalid: '识别结果格式异常，请再说一次',
  entries_missing: '这笔账没听清，请再说一次',
};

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
      '响应 `data = { draft, warnings }`（`78` §2.4）。拒收走 400：amount_missing / direction_missing / agent_json_invalid。',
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
}
