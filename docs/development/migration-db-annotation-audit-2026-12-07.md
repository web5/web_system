# 迁移文件库归属（`-- @database`）合规复查 · 2026-12-07

> 开关：CHANGELOG=off · HISTORY_NOTE=off · FAQ_KEEP=on
> 定位：按既有规则 C1 复查 33 个迁移文件的库归属声明，结论 + 本次修复范围 + 实测证据。
> 规则真源：`docs/development/release-review-checklist.md` **C1**「迁移文件声明目标库：文件头须有 `-- @database <db>` 注解；未声明则落到默认库 → 跨库误写」；实现见 `scripts/apply-migrations.sh:91`。

## 1 为什么要复查

`scripts/apply-migrations.sh` 的目标库解析只有一条判据：

```bash
db="$(grep -m1 -E '^--[[:space:]]*@database[[:space:]]+' "$f" | awk '{print $3}')"   # 缺省 web_system
```

文件没写注解 ⇒ 一律打到 `web_system`。对「本来就打主库」的迁移无害；对「打 `web_system_deploy` / `web_system_knowledge`」的迁移就是**静默错库**——不报错、记账照记、数据在另一个库。

## 2 实测结果（33 个文件）

| 分类 | 数量 | 文件 |
|---|---|---|
| 有注解 | 9 | `0008`（knowledge）、`0009`/`0010_pipeline_task_states`/`0014_deploy_host_scope`/`0021`（deploy）、`0014_mp_account_phone_email`/`0029`/`0030`/`p27`（web_system） |
| 无注解、且正文不涉及 `deploy_*`/`config_*`/`knowledge_*` | 19 | 本意就是打主库，**缺注解但无风险** |
| 无注解、正文涉及 `deploy_*`/`config_*` | 5 | `0002`、`0004`、`0005`、`0006_rename`、`0007` |

5 个里的真缺陷**只有 1 个**：

| 文件 | 判定 | 依据 |
|---|---|---|
| `0002_upload_gateway_admin_tables` | 非缺陷 | 它是 `deploy_*`/`config_*` 这批表**在 `web_system` 里的建表者**（prod `web_system` 现存 24 张 `deploy_*`/`config_*` 表即其产物） |
| `0004_mcp_jobs` | 非缺陷 | 同上，建/改 `web_system.deploy_pipelines` |
| `0005_rename_mini_app_to_mini_contract` | 非缺陷 | 上一代改名，同样在本库内完成；历史件，不追改 |
| `0007_baseline_tables` | 非缺陷 | 同上 |
| **`0006_rename_mini_contract_to_kedou_ai_minigram`** | **缺陷** | 它是**纯 UPDATE 数据回填**，目标是 deploy-console 的**真表**（`web_system_deploy.deploy_modules` 16 行），而在 `web_system` 里同名表只有 2 行空壳（`portal`/`admin`） |

### 2.1 缺陷的实际后果：不是报错，是「执行成功、什么也没改」

| 库 | `deploy_modules` 行数 | `mini-contract` 残留 |
|---|---|---|
| `web_system`（错库，注解缺失时打这里） | 2（`portal`/`admin`） | **0** ⇒ 15 条 UPDATE 全部命中 0 行，零报错 |
| `web_system_deploy`（应打这里） | 16 | **1**（真表仍是旧名） |

记账侧也一样：`0006` 会在 `web_system.schema_migrations` 记一条「已应用」，从此这条改名**永久显示完成**，而真表从未被改。

## 3 三环境残留实测（2026-12-07）

`0006` 的前置声明是「0005 已执行，当前 key 为 `mini-contract`」，实测该前提在三处都成立 —— 也就是**这个迁移至今没有在任何环境真正生效过**：

| 表（`web_system_deploy`） | dev | prod |
|---|---|---|
| `deploy_modules`（`key='mini-contract'`） | 1 | 1 |
| `deploy_module_stage_commands`（`module_key`） | 1 | 1 |
| `deploy_pipelines`（`module_key`） | 1 | 1 |
| 其余 12 张关联表 | 0 | 0 |

与 `docs/development/miniprogram-follow-ups.md` 的 **T1「执行 migrations/0006」⬜ 未执行** 一致（2026-09-20 登记，至今未做）。

## 4 本次改动

**范围：只加一行注释，不动 SQL 正文。**

```diff
+-- @database web_system_deploy
 -- 0006 小程序模块改名：mini-contract → kedou-ai-minigram（科豆 AI 小程序）
```

**微调豁免**：本改动本身零行为变化 —— 注释行不会被 `mysql` 执行；`0006` 在 dev / prod 均已在 `schema_migrations` 记账（重跑会跳过）。改的是「未来新环境从零跑时落在哪个库」，不改任何现存环境的结构或数据。

> 🔴 **订正（2026-12-07 10:3x，本文件初版写错过）**：初版写「本机无 `web_system_deploy` 库」—— **不成立**。本机该库存在且 **78 张表**，`deploy_modules` 里也有 `key='mini-contract'`（`type='frontend'`）。真情况是：**本机 `deploy_pipeline_templates` 已不存在**（早期已被改名成 `deploy_pipelines`），所以在本机跑 `0006` 会在正文第 35 行 `UPDATE deploy_pipeline_templates` 处**报错中断**（前 10 条 UPDATE 已执行、后 5 条未执行），且不会记账 —— 本机全量迁移因此卡在 33/34。见 §5 第 4 条。

### 4.1 dev 单跑实测（2026-12-07，事务包裹 · 出错自动回滚）

在 dev 的 `web_system_deploy` 上以 `START TRANSACTION … COMMIT` 包裹执行注解后的文件，`mysql_exit=0`，无半应用状态。

| 指标（`web_system_deploy`） | 执行前 | 执行后 |
|---|---|---|
| `deploy_modules` `key='mini-contract'` | 1 | **0** |
| `deploy_modules` `key='kedou-ai-minigram'` | 0 | **1**（`name='科豆 AI 小程序'` / `dir='kedou-ai-minigram'` / `type='mini-app'`，`enabled` 仍 1） |
| `deploy_module_stage_commands` `module_key='mini-contract'` | 1 | **0** |
| `deploy_pipelines` `module_key='mini-contract'` | 1 | **0** |

回滚备份（3 表全量 `mysqldump`）在总控任务目录，需回退时可直接 `mysql web_system_deploy < *.sql`。

**实测暴露的一处范围缺口**：`0006` 只改各表的 `module_key`，**不改 `deploy_pipelines` 自身的 `id`/`key`/`name`** —— 执行后该行是 `id='tpl-mini-contract-dev'`、`key='mini-contract-dev'`、`name='mini-contract 发布'`、`module_key='kedou-ai-minigram'`。属「改名只改了一半」，dev 上已可观察。

## 5 还剩什么没做（照实列）

| # | 事项 | 为什么没做 | 建议 |
|---|---|---|---|
| 1 | 在 **prod** 真正执行 `0006`（改 3 行残留） | 会让 `mini-contract` 模块在 prod 改名，属业务可见变更，需单独拍板；dev 已执行（§4.1） | 先看 dev 上 deploy-console 是否正常，再由你决定 prod 是否跟 |
| 2 | `0006` 正文只改 `deploy_modules.key/name/dir/type` 与各表 `module_key`，**不改 `deploy_pipelines.key`/`name`/`id`** | 属执行范围问题，§4.1 已实测确认 | dev 现状已留 `key='mini-contract-dev'`、`name='mini-contract 发布'` 旧标识；如需彻底改名须另写一条迁移 |
| 3 | 另 19 个无注解但打主库的文件 | 无风险，逐个人工加注解收益低 | 下次触碰这些文件时顺手补，不单独立项 |
| 4 | `0006` 正文第 35 行 `UPDATE deploy_pipeline_templates` | `0009` 已把它 RENAME 成 `deploy_pipelines`。**本机已实测：该表不存在 ⇒ 0006 在第 35 行报错中断**（前 10 条 `UPDATE` 已生效、后 5 条未执行、不记账，无事务保护） | 三种处置，建议第 2 种：① 保持现状，只保证「按序号首次执行」的环境能跑；② 给该行加「旧表名存在才执行」的动态 SQL（改正文，需单独方案）；③ 本机永久跳过 0006 并在台账备注原因 |

## 6 复跑命令

```bash
# 逐文件核注解（输出无注解清单）
cd migrations && for f in *.sql; do grep -qm1 -E '^--[[:space:]]*@database[[:space:]]+' "$f" || echo "$f"; done | wc -l   # 修复后应为 23

# 残留统计（dev）
ssh ubuntu@175.27.189.123 'PW=$(grep -E "^DB_PASSWORD=" /data/web_system/.env | cut -d= -f2-); MYSQL_PWD="$PW" mysql -h127.0.0.1 -uroot -N -e "select (select count(*) from web_system_deploy.deploy_modules where \`key\`=\"mini-contract\"), (select count(*) from web_system_deploy.deploy_pipelines where module_key=\"mini-contract\")"'
```
