/**
 * `339` · 记账字符串字段长度上限 —— **唯一真相源**
 *
 * 背景：`create-ledger-entry.dto.ts` 的 4 个字符串字段原先只有 `@IsString()`，无长度上限；
 * 而 DB 列有宽度 ⇒ 超长时 MySQL 抛 1406（`Data too long for column …`），被全局异常过滤器
 * 透出成 5xx + DB 原文（dev 直出）。同处置在 `amountCents` 上已有先例（`@Max` +
 * `LedgerAmountOverflowError`），本文件把同一处置推到字符串字段。
 *
 * 🔴 三处同源，禁止在 DTO / entity / service 里写裸数字：
 *   1. `entities/ledger-entry.entity.ts` 列宽读 `LEDGER_COLUMN_LENGTH`（DDL 镜像）
 *   2. `dto/create-ledger-entry.dto.ts` `@MaxLength` 读 `LEDGER_FIELD_MAX`
 *   3. 测试断言 `LEDGER_FIELD_MAX` 与 entity 列宽的一致性
 *
 * 🔴 `note` 的两套口径**故意不等**：
 *   - 业务上限 `30` 字 = 产品裁决（`337`：PRD `00-设计方案.md:133`「备注…≤30 字」+
 *     原型 `02-原型稿:858/1422`「≤30 字硬截断」+ 已实装 `services/ledger.ts:271` `.slice(0,30)`）；
 *   - 列宽 `60` = DDL 留的余量（历史设计，不为本单做 DDL）。
 *   故 DTO 卡 30，DB 容 60，中间 30 字的余量**不**作为可利用空间（写入路径只有本 DTO）。
 */
export const LEDGER_FIELD_MAX = {
  /** 产品口径 30 字（`337`），**不是**列宽；列宽见 `LEDGER_COLUMN_LENGTH.note` */
  note: 30,
  /** = `ledger_entries.raw_text` varchar(255) */
  rawText: 255,
  /** = `ledger_entries.model_id` varchar(64) */
  modelId: 64,
  /** = `ledger_entries.agent_def_id` varchar(32) */
  agentDefId: 32,
} as const;

/** DDL 列宽（`migrations/0032_ledger_entries.sql` 镜像；entity 装饰器引用此常量） */
export const LEDGER_COLUMN_LENGTH = {
  note: 60,
  rawText: 255,
  modelId: 64,
  agentDefId: 32,
} as const;
