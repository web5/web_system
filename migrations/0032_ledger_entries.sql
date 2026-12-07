-- @database web_system
-- 0032 · 语音记账账目表（ledger_entries）
--
-- ⚠️ 编号说明：本表迁移**必须是 0032**，不是 0031。
--    0031 = `0031_rename_mini_contract_pipeline_identity.sql`（pipeline 身份重命名，PR #774 已占用，
--    且其 `-- @database web_system_deploy` 已在 web_system_deploy 库落账）。凡设计文档里写
--    `migrations/0031_ledger_entries.sql` 的位置，一律以本文件为准（`11` M13 的编号已被占用推翻）。
--
-- 字段真源（只读引用，不改设计文档）：
--   · `78-M0契约实施方案-2026-11-30.md` §1.4 完整 DDL 草案（10-技术方案 §2 原文 + 11 §6 增补列）
--   · `11-记账Agent与落地科豆AI-2026-11-27.md` §0.1（权威口径，覆盖下文任何相反表述）：
--       - M12  raw_text = VARCHAR(255)（`10:55` 的 60、§6 旧稿的 120 均作废）
--             agent_confidence = float（非 DECIMAL/bigint —— mysql2 下会被读成 string，比对静默错）
--             client_ts = BIGINT（端侧按下录音时刻，跨零点基准；与 occurred_at_ms 职责分离）
--       - M31  不建 date_precision 列：月级精度是 draft 层字段、用完即弃。
--             故本表无 date_precision，occurred_at_ms 永远指向具体某天
--       - M63  留痕三列 model_id / fallback_used / agent_def_id（见下）
--       - M72  direction 必须去掉 DEFAULT 'expense'，**不许静默默认方向**。
--             `direction: null` 只在 clarify 草稿层放行，DB 层不给 null 留口子。
--             🔴 实现注意（R1，2026-12-07 用户拍板「甲」）：`ENUM ... NOT NULL` 且不写 DEFAULT 时，
--             MySQL 会**隐式取枚举首值 `expense`** 当默认 → 漏传该列仍静默写 expense（`STRICT_TRANS_TABLES`
--             拦不住，实测见 01-S1 产物 §5-R1）。故改为「可空列 + 表级 CHECK (direction IS NOT NULL)」：
--             漏传 / 显式 NULL → 落 NULL → CHECK 拒绝（错误 3819）→ 真正做到「不许静默」。
--             偏离 `78`/`12` 的 NOT NULL 字面写法，取舍理由见 01-S1-建表与落账-rd-engineer.md §5-R1。
--
-- 金额一律**整数分**（INT UNSIGNED），禁止 float/double；**0 是合法金额**（免费领取 / 0 元挂号）。
-- 幂等：CREATE TABLE IF NOT EXISTS（与 0029/0030 同风格），可重复执行。
--
-- 列名与 TypeORM SnakeNamingStrategy 推导逐字对齐（entity 写 camelCase，落库自动转 snake）：
--   occurredAtMs→occurred_at_ms / tzOffsetMin→tz_offset_min / categoryCode→category_code
--   clientId→client_id / clientTs→client_ts / agentConfidence→agent_confidence
--   amountCents→amount_cents / rawText→raw_text / parsePath→parse_path / asrChannel→asr_channel
--   modelId→model_id / fallbackUsed→fallback_used / agentDefId→agent_def_id
--
-- 🔴 DDL 是真源（`12` §6-A）：prod 为 synchronize:false，实体只影响运行时读写，
--    列不存在就是不存在 —— 新增/改列只有本文件作数。
--
-- 契约文档：docs/development/reports/2026-12-07-记账M0-S1-ledger_entries建表契约.md

CREATE TABLE IF NOT EXISTS `ledger_entries` (
  `id`               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',
  `user_id`          VARCHAR(64)  NOT NULL COMMENT '归属用户，取自 token；仓库口径 varchar(64)，非 bigint',
  `client_id`        VARCHAR(64)  NOT NULL COMMENT '端侧幂等键（uuid v4）；配 uniq_ledger_user_client 防连点/重传重复记账',
  `direction`        ENUM('expense','income') NULL COMMENT '收支方向；M72：DB 层禁静默默认方向 —— 可空列 + 表级 CHECK 真拦（NOT NULL 的 ENUM 会被 MySQL 隐式取首值 expense）',
  `amount_cents`     INT UNSIGNED NOT NULL COMMENT '金额（分），整数存储避免浮点误差；0 为合法金额',
  `category_code`    VARCHAR(16)  NOT NULL DEFAULT 'other' COMMENT 'other|food|transport|shopping|home|fun|medical|edu|social|salary（共 10 code）',
  `note`             VARCHAR(60)  NOT NULL DEFAULT '' COMMENT '备注，端侧限 30 字，库里留余量',
  `occurred_at_ms`   BIGINT       NOT NULL COMMENT '发生时间 UTC epoch ms；基准=录音时刻，非落库时刻',
  `tz_offset_min`    SMALLINT     NOT NULL DEFAULT 480 COMMENT '记账时本地时区偏移，月度聚合用',
  `source`           ENUM('voice','manual') NOT NULL DEFAULT 'voice' COMMENT '录入方式',
  `parse_path`       ENUM('rule','llm','manual') NOT NULL DEFAULT 'manual' COMMENT '解析路径，用于量化兜底占比',
  `asr_channel`      ENUM('self','none') NOT NULL DEFAULT 'none' COMMENT 'self=自建ASR none=未走语音',
  `raw_text`         VARCHAR(255) NOT NULL DEFAULT '' COMMENT 'ASR 原文（M12 宽度=255：60/120 均作废）；仅纠错调优，不进列表出参',
  `agent_confidence` FLOAT        NULL COMMENT 'agent 自报置信度 0~1（M12：float 非 DECIMAL，避免 mysql2 读成 string）',
  `client_ts`        BIGINT       NULL COMMENT '端侧按下录音的 UTC epoch ms（跨零点基准，M12）',
  `model_id`         VARCHAR(64)  NOT NULL DEFAULT '' COMMENT '配置模型裸名（deepseek-v4-flash）；M63：配置值，非实跑值',
  `fallback_used`    TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'M63：1=实际回落 hy3，端侧上报（弱证据）；此时 model_id 不得作为「由该模型生成」的证据',
  `agent_def_id`     VARCHAR(32)  NOT NULL DEFAULT '' COMMENT 'M63：固定 ledger，追溯 agent 定义/备案号',
  `created_at`       DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at`       DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  `deleted_at`       DATETIME(6)  NULL COMMENT '软删；NULL=未删，所有查询强制 IS NULL',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_ledger_user_client` (`user_id`,`client_id`),
  KEY `idx_ledger_user_time` (`user_id`,`occurred_at_ms`),
  KEY `idx_ledger_user_cat`  (`user_id`,`direction`,`category_code`),
  CONSTRAINT `chk_ledger_direction_not_null` CHECK (`direction` IS NOT NULL)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='语音记账账目';
