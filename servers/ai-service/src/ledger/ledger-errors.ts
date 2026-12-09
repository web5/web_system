/**
 * ledger-errors.ts —— 记账 M0 · 拒收码 → HTTP 状态 / 展示文案（**纯数据，零依赖**）
 *
 * 为什么单独一个文件：码表是「服务端拒收契约」，既被 controller 消费，也需要被单测直接断言
 * （`entries_empty` 必须是 400、必须有文案）。若把它写在 `ledger.controller.ts` 里，
 * 单测为了读一个常量就得把 `AuthGuard → @web-system/shared` 整条链拉进来（会触发 ts-jest
 * 对 workspace dist JS 的 `allowJs` 警告噪音）。抽出来后码表可被纯单测消费，**行为零变更**。
 *
 * | 码 | 状态 | 依据 |
 * |---|---|---|
 * | `amount_missing` | **400** | `11` M56「record + amount_cents=null → 服务端拒收整条（4xx）」 |
 * | `direction_missing` | **400** | `11` M72「record ❌（与 amount_cents:null **同规则**）」 |
 * | `agent_json_invalid` | **400** | `11` §4 步骤 1（final 原文取不出 JSON，属客户端输入问题） |
 * | `entries_empty` | **400** | `11` M15/M23 反例（record/multi 却 0 笔 → 端侧渲染 0 行空卡） |
 *
 * 🔴 **不发 5xx**：以上全部是「输入不合契约」，不是服务端故障；5xx 只留给真正的未捕获异常
 *    （由全局 `UnifiedExceptionFilter` 兜，与本表无关）。
 *
 * ⚠️ `direction_missing` / `entries_empty` 均为落码阶段新增，需回写 `78` §2.4 码表（`rd-product` 负责）。
 */
import { HttpStatus } from '@nestjs/common';
import type { LedgerNormalizeErrorCode } from './ledger-normalize';

export const LEDGER_ERROR_HTTP_STATUS: Record<LedgerNormalizeErrorCode, number> = {
  amount_missing: HttpStatus.BAD_REQUEST,
  direction_missing: HttpStatus.BAD_REQUEST,
  agent_json_invalid: HttpStatus.BAD_REQUEST,
  entries_empty: HttpStatus.BAD_REQUEST,
};

/** 拒收文案（端侧可直接展示；`78` §2.4：warnings 不用于展示，故这里给的是人话） */
export const LEDGER_ERROR_MESSAGES: Record<LedgerNormalizeErrorCode, string> = {
  amount_missing: '这笔没说金额，请再说一次',
  direction_missing: '这笔没说是收入还是支出，请再说一次',
  agent_json_invalid: '识别结果格式异常，请再说一次',
  entries_empty: '这笔账没听清，请再说一次',
};

/**
 * 批量落库「某项非法 → 整批不记」的业务错误（303 §6.4 / V16）
 *
 * carry `failedIndexes`（0-based 下标），由 controller 映射为 HTTP 400 + code4000 +
 * `data.failedIndexes`。故 DTO 层刻意不 `@ValidateNested`，逐笔校验下沉到 service，
 * 才能给出「第 N 笔」的精确下标。单笔接口 / 既有 normalize 码表零改动。
 */
export class LedgerBatchInvalidError extends Error {
  /**
   * @param failedIndexes 0-based 非法下标
   * @param kind `field` = 逐笔字段不合法（X6/V16）；`duplicate_client_id` = **同一批内 clientId 重复**
   *        （`333 §6.3` c2：请求自相矛盾，不是「重放」，落在 A 保护范围外）。
   *        🔴 两种文案必须可区分：与 V3.7「部分 clientId 已属于别的批次」处置完全不同，
   *        端侧不得把它复用成「内容冲突」分支。
   */
  constructor(
    public readonly failedIndexes: number[],
    kind: 'field' | 'duplicate_client_id' = 'field',
  ) {
    const display = failedIndexes.map((i) => i + 1).join('、');
    super(
      kind === 'duplicate_client_id'
        ? `同一批内 clientId 重复（第 ${display} 笔），本批未记`
        : `第 ${display} 笔字段不合法，本批未记`,
    );
    this.name = 'LedgerBatchInvalidError';
    // 保留原型链，`instanceof` 在 ES2021 target 下可靠
    Object.setPrototypeOf(this, LedgerBatchInvalidError.prototype);
  }
}

/**
 * 金额/数值越界 → 400 + 固定文案（`324` D-4）
 *
 * 为什么需要：`amount_cents` 是 `INT UNSIGNED`（上限 4294967295），DTO 只校 `@Min(0)` 时
 * 2^32 一类的值会穿透到 DB，MySQL 抛 `Out of range value for column 'amount_cents' at row 1`
 * —— 该原文**含列名**，且被全局过滤器透出成 500。故两头都堵：DTO `@Max(AMOUNT_MAX_CENTS)` +
 * 本错误兜底（DB 层仍有漏网时用）。
 */
export const LEDGER_AMOUNT_OVERFLOW_MESSAGE = '金额超出可记账范围（单笔上限 100 万元），请核对后重试';

export class LedgerAmountOverflowError extends Error {
  constructor() {
    super(LEDGER_AMOUNT_OVERFLOW_MESSAGE);
    this.name = 'LedgerAmountOverflowError';
    Object.setPrototypeOf(this, LedgerAmountOverflowError.prototype);
  }
}

/**
 * 字符串字段超长 → 400 + 固定文案（`339`，与 `LedgerAmountOverflowError` 同形）
 *
 * 为什么需要：`note/rawText/modelId/agentDefId` 都有 DB 列宽，DTO 现在是主防线
 * （`@MaxLength` + `LEDGER_FIELD_MAX`），但未来新增直连写路径 / DTO 漏改时仍可能穿到 DB，
 * MySQL 抛 1406 `Data too long for column 'xxx' at row 1` —— 该原文**含列名**，
 * 被全局过滤器透出成 5xx。故服务侧双保险：1406 → 本错误 → controller 400 / code4000。
 *
 * 🔴 文案**固定**且不含列名 / 表名 / 字段值 —— DB 原文只允许进服务端日志。
 */
export const LEDGER_FIELD_TOO_LONG_MESSAGE = '输入内容超出长度上限，请精简后重试';

export class LedgerFieldTooLongError extends Error {
  constructor() {
    super(LEDGER_FIELD_TOO_LONG_MESSAGE);
    this.name = 'LedgerFieldTooLongError';
    Object.setPrototypeOf(this, LedgerFieldTooLongError.prototype);
  }
}

/**
 * 并发同批「无法判定归属」→ 409 + 固定文案（`321` D-9）
 *
 * 只在「事务撞 1062/1213，且回读既不能按 batchId 也不能按 clientId 判全」时抛出。
 * 🔴 文案**不含**表名 / 索引名 / clientId / `Deadlock found…` —— 这些只进服务端日志。
 */
export const LEDGER_BATCH_CONFLICT_MESSAGE = '这批账目正在处理中，请稍后重试';

export class LedgerBatchConflictError extends Error {
  constructor() {
    super(LEDGER_BATCH_CONFLICT_MESSAGE);
    this.name = 'LedgerBatchConflictError';
    Object.setPrototypeOf(this, LedgerBatchConflictError.prototype);
  }
}
