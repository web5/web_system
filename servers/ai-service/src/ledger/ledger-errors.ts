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
