import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Req,
  Res,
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
};

/** 拒收文案（端侧可直接展示；`78` §2.4：warnings 不用于展示，故这里给的是人话） */
export const LEDGER_ERROR_MESSAGES: Record<LedgerNormalizeErrorCode, string> = {
  amount_missing: '这笔没说金额，请再说一次',
  direction_missing: '这笔没说是收入还是支出，请再说一次',
  agent_json_invalid: '识别结果格式异常，请再说一次',
};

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
export class LedgerController {
  private readonly logger = new Logger(LedgerController.name);

  constructor(private readonly ledgerService: LedgerService) {}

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
