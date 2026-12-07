-- 0031 补齐 pipeline 自身标识：tpl-mini-contract-dev → tpl-kedou-ai-minigram-dev
--
-- @database web_system_deploy
-- 背景：0006 只改了 module_key，未改 deploy_pipelines 自身的 id / key / name，
--       于是模块已叫 kedou-ai-minigram，它的流水线仍叫 mini-contract-dev（台账 9481）。
--       本迁移把「模块 key 与目录/流水线同名」的约定补齐，属 0006 的收尾，不新建语义。
-- 前置：0006 已执行（module_key 已是 kedou-ai-minigram）。
-- 影响面（prod 2026-12-07 实测）：
--   deploy_pipelines.id                       1 行
--   deploy_pipelines.key                      1 行
--   deploy_pipeline_vars.pipeline_id          6 行
--   deploy_pipeline_step_commands.template_id 3 行
--   deploy_approvals / deploy_pipeline_steps / deploy_release_events / deploy_release_locks  各 0 行
-- 幂等：全部按旧值定位，重跑命中 0 行；子表先改、主表后改（无 FK，顺序是防中途可见脏引用）。
-- 回滚：见同批次备份；反向 UPDATE 即可（旧值唯一可定位）。
-- 注意：该模块当前停用、deploy_deployments 无该模块历史行 ⇒ 不存在「旧产物路径按 key 寻址」的断链风险。

START TRANSACTION;

-- 1) 子表先改（引用 pipeline_id / template_id 的四类）
UPDATE deploy_pipeline_vars
   SET pipeline_id = 'tpl-kedou-ai-minigram-dev'
 WHERE pipeline_id = 'tpl-mini-contract-dev';

UPDATE deploy_pipeline_step_commands
   SET template_id = 'tpl-kedou-ai-minigram-dev'
 WHERE template_id = 'tpl-mini-contract-dev';

UPDATE deploy_approvals
   SET pipeline_id = 'tpl-kedou-ai-minigram-dev'
 WHERE pipeline_id = 'tpl-mini-contract-dev';

UPDATE deploy_pipeline_steps
   SET pipeline_id = 'tpl-kedou-ai-minigram-dev'
 WHERE pipeline_id = 'tpl-mini-contract-dev';

UPDATE deploy_release_events
   SET pipeline_id = 'tpl-kedou-ai-minigram-dev'
 WHERE pipeline_id = 'tpl-mini-contract-dev';

UPDATE deploy_release_locks
   SET pipeline_id = 'tpl-kedou-ai-minigram-dev'
 WHERE pipeline_id = 'tpl-mini-contract-dev';

-- 2) 主表三标识
UPDATE deploy_pipelines
   SET id   = 'tpl-kedou-ai-minigram-dev',
       `key` = 'kedou-ai-minigram-dev',
       name  = 'kedou-ai-minigram 发布'
 WHERE id = 'tpl-mini-contract-dev';

-- 3) 校验（应全部为 0 / 1）
-- SELECT 'old_id_left'    k, COUNT(*) v FROM deploy_pipelines WHERE id = 'tpl-mini-contract-dev'
-- UNION ALL SELECT 'old_key_left',  COUNT(*) FROM deploy_pipelines WHERE `key` = 'mini-contract-dev'
-- UNION ALL SELECT 'old_vars_left', COUNT(*) FROM deploy_pipeline_vars WHERE pipeline_id LIKE '%mini-contract%'
-- UNION ALL SELECT 'old_steps_cmd', COUNT(*) FROM deploy_pipeline_step_commands WHERE template_id LIKE '%mini-contract%'
-- UNION ALL SELECT 'new_row',       COUNT(*) FROM deploy_pipelines
--   WHERE id = 'tpl-kedou-ai-minigram-dev' AND `key` = 'kedou-ai-minigram-dev'
--     AND name = 'kedou-ai-minigram 发布' AND module_key = 'kedou-ai-minigram';

COMMIT;
