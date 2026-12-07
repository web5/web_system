-- @database web_system_deploy
-- 0006 小程序模块改名：mini-contract → kedou-ai-minigram（科豆 AI 小程序）
-- 微调豁免（2026-12-07）：补库归属注解，零行为变化 —— 注释不被执行，
--   dev/prod 均已记账不会重放；复查与实测见 docs/development/migration-db-annotation-audit-2026-12-07.md
--
-- 背景：apps/mini-contract 更名为 apps/kedou-ai-minigram（产品定位从「合同翻译官」扩展为「科豆 AI」多能力小程序：
--       翻译 / 合同评估 / 对话 三 Tab）。发布平台按「key 与目录同名」约定同步改名。
-- 同步：scripts/modules.json 的 key / name / dir / type 已改
--       （kedou-ai-minigram / 科豆 AI 小程序 / kedou-ai-minigram / mini-app）。
--       type 由 frontend 改为 mini-app：小程序构建是「用 miniprogram-ci 上传微信」，不是 vite 打包静态产物，
--       类型对了才能命中 DEFAULT_BUILD_TEMPLATE['mini-app'] 的正确默认构建命令。
-- 前置：0005 已执行（当前模块 key 为 'mini-contract'）。
--
-- 目标库：发布平台库（deploy-console 的 DB_NAME，本地默认 web_system_deploy；
--         dev/堡垒机已迁到同一份云 MySQL 的 web_system_deploy，不是业务库 web_system）
-- 执行：mysql -u <user> -p web_system_deploy < migrations/0006_rename_mini_contract_to_kedou_ai_minigram.sql
-- 执行后：restart deploy-console（web-deploy-console）、gateway（web-gateway）以清内存缓存。
-- 建议先备份：mysqldump -u <user> -p web_system_deploy > /tmp/web_system_deploy_before_0006.sql
--
-- 注意：该模块当前处于停用状态（构建命令 `node scripts/upload.js` 需小程序私钥，缺凭据），
--       故本次改名不涉及线上发布中断；改名后模块仍保持停用，由配置侧决定是否启用。

-- 0) 前置确认：应看到 1 行 key='mini-contract'
-- SELECT `key`, name, dir FROM deploy_modules WHERE `key` = 'mini-contract';

-- 1) 模块注册表（种子来源 scripts/modules.json）
UPDATE deploy_modules
SET `key` = 'kedou-ai-minigram',
    name  = '科豆 AI 小程序',
    dir   = 'kedou-ai-minigram',
    type  = 'mini-app'
WHERE `key` = 'mini-contract';

-- 2) 关联表：module_key
UPDATE deploy_deployments            SET module_key = 'kedou-ai-minigram' WHERE module_key = 'mini-contract';
UPDATE deploy_module_stage_commands  SET module_key = 'kedou-ai-minigram' WHERE module_key = 'mini-contract';
UPDATE deploy_pipelines              SET module_key = 'kedou-ai-minigram' WHERE module_key = 'mini-contract';

-- 注意（2026-12-07）：本第 5 条 UPDATE 的目标表名会「漂移 / 消失」，故改成动态选表。
--   ⚠️ 引用本语句请用「第 5 条 UPDATE（目标 deploy_pipeline_templates）」，**不要用行号**。
--      非要用行号时请写**双版本**：「HEAD 5438dea7 的 :38（旧版 c5737e44 的 :35）」——
--      两版差 3 行来自 #765 给文件头加的 3 行注解，是**版本差不是算错**；
--      本 commit 之后行号又变了一次，将来每次改文件头注释都会漂。正文共 15 条 UPDATE，按序数定位不会歧义。
--
--   表名事实：p9（archive/migrations/p9-rename-pipeline-tables.mjs，2026-09-17）做的是**双向 RENAME**：
--     :117  deploy_pipelines          → deploy_pipeline_runs   （执行记录；实体 deploy-pipeline.entity.ts:36）
--     :119  deploy_pipeline_templates → deploy_pipelines       （流水线定义；实体 deploy-pipeline-template.entity.ts:19）
--   即 `deploy_pipelines` 一名两表：改名之前它是执行记录，改名之后它是流水线定义。
--   若硬写旧表名，在「旧名已不存在」的库上会 ERROR 1146 → mysql 批量模式遇错即中止
--   → runner 的记账 INSERT 也写不进去（scripts/apply-migrations.sh:184 把正文与记账拼成同一个管道，无事务）
--   → 每次执行都红且永不自愈。
--   防御范式照抄 0009_pipeline_vars_and_template_env.sql（该文件共 4 处 information_schema：
--   :16 说明，:56 TABLES 选表，:62 COLUMNS，:70 STATISTICS）；本语句只需要「选表」这一类。
--
--   【当前库内形态（库侧实测，本文件无法自证）】
--   dev/prod 的 web_system_deploy 里 `deploy_pipeline_templates` **存在**，各 1 行 module_key='*'（COUNT(*) 实测；
--   两环境该行的 id 与时间戳完全一致 = 同源克隆）。
--   它的来历：**TypeORM `synchronize` 在实体表名还叫 deploy_pipeline_templates 的时期建出来的**——
--   库里的 `uq_tpl_module_name` 与哈希索引名 `IDX_5013344e3811726c465b357723`，与该实体
--   （deploy-pipeline-template.entity.ts:19-23 的 @Unique / 列注释）逐字同源。
--   ⇒ **`grep "CREATE TABLE"` 永远抓不到它（synchronize 不产生 DDL 字符串），
--     「仓内无 DDL」不等于「没人会建它」。**
--   它**不是**改名之前那张流水线定义表：本表**没有 `env` 列**（`deploy_pipelines` 有）。
--   判「新表/老表」请看 `env` 列，不要看 key/name/nodes（两者都有）。
--
--   【会不会 1146：三态，别混】
--     · 现有 dev/prod → 表在、命中 0 行 ⇒ **不 1146，纯空转**。
--       且这两处账本已有 0006 行（apply-migrations.sh:178 只比文件名）⇒ **本文件对它们永不执行**，
--       本改动对 dev/prod 是彻底的 no-op。
--     · 全新库 + 只跑仓内 migrations + synchronize 关 → **必 1146**（这正是本改动要挡的路径）。
--     · 全新库但 synchronize 开 → 该表可能被自动建出 ⇒ **时好时坏**。
--   synchronize 开关判据见 servers/deploy-console/src/config/db-synchronize.ts:39-59
--   （显式 DB_SYNCHRONIZE 优先 → NODE_ENV=production 关 → 远端非回环库关 → 其余默认开）。
--   ⇒ 本改动的真实收益是「**让重建路径（bootstrap.sh / 影子库）不再卡在 0006**」，不是「修线上 1146」。
--   表在时命中不了 'mini-contract' ⇒ 空转；表不在时回落到 `deploy_pipelines`（改名后的流水线定义表，
--   与第 4 条 UPDATE 覆盖的行相同）⇒ 幂等重复、不产生额外变化，且**不会 1146**。
--
--   【候选顺序为什么是「旧名优先」，与 0009 相反 —— 不要对调】
--   0009 那段防御是**在 p9 改名之后才补的**（其注释自述「2026-09-17，晚于本文件」），补的时候该位置
--   只剩一个候选，所以 `ORDER BY FIELD` 的顺序对它无所谓（「新名优先」只是在只有一个候选时的无差别写法）。
--   本语句按 p9 之前的命名体系书写（当时 `deploy_pipelines` = 执行记录）。旧库上两候选并存时，
--   「新名优先」会选中执行记录表、与第 4 条撞成同一张而**漏掉定义表**。
--   保留「旧名优先」是为了**维持原文件的语义**（旧名还在就还打旧名），顺序不是风格而是行为：
--   临时库双表实测——本写法改定义表；把两个候选对调后定义表漏改、打的是执行记录表。
--   ⚠️ 不要为了「与 0009 写法一致」把下面 IN / FIELD 里的两个名字对调。
--   若将来 templates 这个名字被「用户模板」复用，旧名优先会选中那张新表（module_key 只有 '*'）→ 仍是空转。
--
--   【已知局限（不在本改动范围）】
--   · 下面「两张表都不在」的提示分支在整份文件里**不可达**——第 4 条 UPDATE 硬写 `deploy_pipelines`
--     会先报 1146，动态块根本没跑到。**而且即使可达也看不见**：runner 只在失败时打印 `tail -5`
--     （apply-migrations.sh:184-189），而这条提示排在第 4 条之后，进不了那个窗口。
--     保留该分支只为「单跑本块」时仍有可读输出；**它不是告警机制**，不要据此认为缺表会被看见。
--   · `SET @db := DATABASE()` 依赖连接已选库；未选库时 @db 为 NULL → 会误走「均不存在」分支
--     （提示说「均不存在」而表其实存在，且静默漏改）。本文件有 `-- @database web_system_deploy` 注解、
--     runner 按注解选库，实际不受影响。
SET @db := DATABASE();
SET @tpl_table := (
  SELECT TABLE_NAME FROM information_schema.TABLES
   WHERE TABLE_SCHEMA = @db
     AND TABLE_NAME IN ('deploy_pipeline_templates', 'deploy_pipelines')
   ORDER BY FIELD(TABLE_NAME, 'deploy_pipeline_templates', 'deploy_pipelines') LIMIT 1
);
SET @sql := IF(@tpl_table IS NULL,
  'SELECT ''[0006] deploy_pipeline_templates / deploy_pipelines 均不存在，本条无可改行（非漏改，请确认库已初始化）'' AS migration_0006_warning',
  CONCAT('UPDATE `', @tpl_table, '` SET module_key = ''kedou-ai-minigram'' WHERE module_key = ''mini-contract'''));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE deploy_canary_rules           SET module_key = 'kedou-ai-minigram' WHERE module_key = 'mini-contract';
UPDATE deploy_approvals              SET module_key = 'kedou-ai-minigram' WHERE module_key = 'mini-contract';
UPDATE deploy_release_events         SET module_key = 'kedou-ai-minigram' WHERE module_key = 'mini-contract';
UPDATE notification_logs             SET module_key = 'kedou-ai-minigram' WHERE module_key = 'mini-contract';
UPDATE config_snapshots              SET module_key = 'kedou-ai-minigram' WHERE module_key = 'mini-contract';
UPDATE config_items                  SET module_key = 'kedou-ai-minigram' WHERE module_key = 'mini-contract';

-- 3) 用 component 记模块的两张表
UPDATE deploy_versions SET component = 'kedou-ai-minigram' WHERE component = 'mini-contract';
UPDATE deploy_tasks    SET component = 'kedou-ai-minigram' WHERE component = 'mini-contract';

-- 4) 发布锁 lock_key 形如 'mini-contract@dev'
UPDATE deploy_release_locks
SET lock_key = REPLACE(lock_key, 'mini-contract@', 'kedou-ai-minigram@')
WHERE lock_key LIKE 'mini-contract@%';

-- 5) 环境 ports（JSON：{ moduleKey: 'host:port' }）里若以模块 key 为键
UPDATE deploy_environments
SET ports = REPLACE(ports, '"mini-contract"', '"kedou-ai-minigram"')
WHERE ports LIKE '%"mini-contract"%';

-- 6) 校验：均应返回 0 行 / 0 计数
-- SELECT `key`, name, dir FROM deploy_modules WHERE `key` = 'mini-contract';
-- SELECT 'deploy_deployments' AS t, COUNT(*) AS leftover FROM deploy_deployments WHERE module_key = 'mini-contract'
-- UNION ALL SELECT 'deploy_module_stage_commands', COUNT(*) FROM deploy_module_stage_commands WHERE module_key = 'mini-contract'
-- UNION ALL SELECT 'deploy_pipelines', COUNT(*) FROM deploy_pipelines WHERE module_key = 'mini-contract'
-- UNION ALL SELECT 'deploy_versions', COUNT(*) FROM deploy_versions WHERE component = 'mini-contract'
-- UNION ALL SELECT 'deploy_modules(new)', COUNT(*) FROM deploy_modules WHERE `key` = 'kedou-ai-minigram';
