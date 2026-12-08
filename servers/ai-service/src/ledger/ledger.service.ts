import { Injectable, Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  LedgerNormalizeError,
  normalizeLedger,
  parseAgentJson,
  type NormalizeResult,
  type RawAgentPayload,
} from './ledger-normalize';
import {
  LedgerAgentPayloadDto,
  type NormalizeLedgerDto,
} from './dto/normalize-ledger.dto';

/**
 * 记账 M0 · 归一化编排层
 *
 * 职责边界（`78` §2.2）：
 * - 本层只做**编排 + 两道校验**，归一化逻辑一律在纯函数 `ledger-normalize.ts`（零 IO、可单测）。
 * - **不落库**（`11` §6 / `78` §2.5：normalize 是纯计算）。
 * - **不调 LLM**：`agentJson` 由端侧（agent 链路）给，本接口只解析+归一化。
 *
 * 两道校验的分工：
 * | 层 | 拦什么 | 依据 |
 * |---|---|---|
 * | DTO（`class-validator`） | 请求体形状 + `entries[].direction` **值域**（非 null 且非枚举 → 400） | `78` §2.2 N2 / M43 |
 * | 本层 intent 级前置校验 | `intent=record` 且 `direction / amount_cents = null` → **拒收 4xx** | M56 / M72 |
 * | 纯函数（S2） | 越界降级、白名单回落、日期阶梯、`multi` 遇 null **整句降级 clarify** | M25/M31/M75 … |
 */
@Injectable()
export class LedgerService {
  private readonly logger = new Logger(LedgerService.name);

  /**
   * @throws LedgerNormalizeError `agent_json_invalid` / `amount_missing` / `direction_missing`
   *         —— 三者都由 controller 映射成 **4xx**（C3 口径见 `ledger.controller.ts` 的码表）
   */
  async normalize(dto: NormalizeLedgerDto, userRef?: string): Promise<NormalizeResult> {
    // ① 取 final 原文 → 解析（兼容 ```json 围栏与前后杂字；失败 → agent_json_invalid）
    //    也接受端侧已解析好的对象（DTO 的 IsAgentJsonPayload 已放行该形态）
    const payload: RawAgentPayload =
      typeof dto.agentJson === 'string'
        ? parseAgentJson(dto.agentJson)
        : (dto.agentJson as RawAgentPayload);

    // ② 第二道：已解析 payload 的**形状与值域**（脏 direction / entries 非数组 → 400）
    await this.assertPayloadShape(payload);

    // ③ 第三道：intent 级语义（M56 / M72 —— 纯函数里 record 是被「降级」兜底的，
    //    但 M-表 要求 record 遇 null **拒收**而非降级，故在此前置拦下）
    this.assertRecordComplete(payload);

    // ④ 交纯函数归一化（传入已解析对象，避免二次解析）
    const result = normalizeLedger({
      agentJson: payload,
      rawText: dto.rawText,
      clientTs: dto.clientTs,
      tzOffsetMin: dto.tzOffsetMin,
    });

    this.logger.log(
      `normalize: intent=${result.draft.intent} entries=${result.draft.entries.length} ` +
        `warnings=[${result.warnings.join(',')}] user=${userRef ?? '-'} clientTs=${dto.clientTs}`,
    );
    return result;
  }

  /**
   * 已解析 payload 的 class-validator 校验。
   *
   * ⚠️ 这里用**裸 `validate()`**（不是全局 `ValidationPipe`），故意 `whitelist:false`
   * ——agent 可能多吐字段（如 `target`/`period`），多字段不该 400（`78` §2.4 只对
   * 「白名单外的**值**」定降级，未定「多字段即拒」）。请求体那一层仍受全局
   * `forbidNonWhitelisted` 约束，两者不冲突。
   */
  private async assertPayloadShape(payload: RawAgentPayload): Promise<void> {
    const instance = plainToInstance(LedgerAgentPayloadDto, payload, {
      excludeExtraneousValues: false,
    });
    const errors = await validate(instance, {
      whitelist: false,
      forbidNonWhitelisted: false,
      skipMissingProperties: true,
    });
    if (errors.length === 0) return;

    const detail = errors
      .flatMap((e) =>
        Object.entries(e.constraints ?? {}).map(([k, v]) => `${e.property}.${k}: ${v}`),
      )
      .slice(0, 3)
      .join(' | ');
    this.logger.warn(`agent payload 形状非法 → agent_json_invalid：${detail}`);
    // 复用既有码（形状非法 ≈ final 不合 schema），避免为同一类问题新增码
    throw new LedgerNormalizeError('agent_json_invalid');
  }

  /**
   * `11` M56 / M72：`intent=record` 下「缺金额」与「缺方向」都属**非法输出**，整条拒收。
   *
   * 为什么不靠纯函数：纯函数对 `record+null` 走「兜底降级 clarify」（保 S2 用例与
   * `multi` 降级语义不变），但 M-表对 `record` 要求的是**4xx**，两件事必须分层表达。
   * `multi` 遇 null **不在此拦** —— M72 对 `multi` 的口径是「整句降级 clarify」，交给纯函数。
   *
   * 盲测 RC-3（2026-12-07）：`record + entries:[]` 曾 200 + `warnings=[]` → 端侧照 M15 置卡
   * 渲染 0 行空卡。`record` / `multi` 均为「应产生确认卡」的意图，0 笔即非法输出 → 400
   * `entries_empty`（`11` M15/M23 反例）。
   */
  private assertRecordComplete(payload: RawAgentPayload): void {
    // 白名单外的 intent 会被纯函数降级 clarify（`78` §2.4），不需要在此拦
    const intentRaw = typeof payload.intent === 'string' ? payload.intent : '';
    if (intentRaw !== 'record' && intentRaw !== 'multi') return;

    const entries = Array.isArray(payload.entries) ? payload.entries : [];
    if (entries.length === 0) throw new LedgerNormalizeError('entries_empty');

    // 方向/金额的拒收规则只对 record（`11` M56 / M72；multi 遇 null 走纯函数降级 clarify）
    if (intentRaw !== 'record') return;

    for (const raw of entries) {
      const amountMissing = raw?.amount_cents === null || raw?.amount_cents === undefined;
      if (amountMissing) throw new LedgerNormalizeError('amount_missing');

      const directionMissing = raw?.direction === null || raw?.direction === undefined;
      if (directionMissing) throw new LedgerNormalizeError('direction_missing');
    }
  }
}
