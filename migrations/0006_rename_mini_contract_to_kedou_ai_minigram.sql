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

-- 注意（2026-12-07）：deploy_pipeline_templates 已由 archive/migrations/p9-rename-pipeline-tables.mjs
--   RENAME 成 deploy_pipelines。p9 是「两张表互换链」，不是单向改名：
--     deploy_pipelines          → deploy_pipeline_runs    （执行记录；实体 deploy-pipeline.entity.ts:36）
--     deploy_pipeline_templates → deploy_pipelines        （流水线定义；实体 deploy-pipeline-template.entity.ts:19）
--   即 `deploy_pipelines` 这个名字在 p9 前后指「两张不同的表」。若硬写旧表名会 ERROR 1146，
--   mysql 批量模式遇错即中止 → 记账写不进去 → 每次执行都红且永不自愈。
--   防御范式照抄 0009_pipeline_vars_and_template_env.sql（该文件共 4 处 information_schema：
--   :16 说明，:56 TABLES 选表，:62 COLUMNS，:70 STATISTICS）；本语句只需要「选表」这一类。
--   命中 deploy_pipelines 时，语义上打的就是**原 templates 表**（互换链的结果），与 0009 的口径一致，
--   不是「换一个表名照样打」。
--
--   【候选顺序为什么是「旧名优先」，与 0009 相反 —— 不要对调】
--   0009 写在 p9 改名之后：那处选表时旧名已消失、只剩一个候选，所以 `ORDER BY FIELD` 的顺序对它无所谓
--   （它写「新名优先」只是在只有一个候选时的无差别写法）。
--   本语句则按 p9 之前的命名体系书写：第 34 行 `deploy_pipelines` = 执行记录，本行 = 流水线定义表。
--   在 p9 之前的库上两个候选并存，若「新名优先」会选中执行记录表 —— 与第 34 行撞成同一张、
--   同时漏掉流水线定义表。故此处必须「旧名优先」；p9 之后旧名不存在、只剩一个候选，两种顺序完全等价。
--   ⚠️ 不要为了「与 0009 写法一致」把下面 IN / FIELD 里的两个名字对调：
--      p9 之前的库会因此漏改流水线定义表，并与第 34 行重复打执行记录表。
--   两张表都不在时打印一行提示，而不是静默通过 —— 避免把「会不会漏改」变成不可见。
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
