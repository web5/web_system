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

`0006` 的前置声明是「0005 已执行，当前 key 为 `mini-contract`」。下表是 **2026-12-07 上午（约 10:00–10:20，早于当天处置）的实测快照**，该前提在当时三处都成立 —— 但由此**不能**推出下文初版那句「任何环境都没生效过」。

> 🔴 **时点订正（2026-12-07 二次订正）** —— 原文：「也就是**这个迁移至今没有在任何环境真正生效过**」。该断言**已被当天 10:21 / 10:31 的处置覆盖，不再成立**。
> 依据【转述】`/Users/geekwen/AiWorkspace/30-任务产物/2026-12-07-web_system三库连接方式摸底/prod执行0006与账本纠偏-回执-2026-12-07.md`（其时间栏为 `2026-12-07 10:30–10:37`）：
> - **prod 10:31** 以 `START TRANSACTION … COMMIT` 执行 `0006`，`mysql_exit=0`，`deploy_modules` / `deploy_module_stage_commands` / `deploy_pipelines` 三处 `mini-contract` 残留归零、`kedou-ai-minigram` 就位；
> - **dev 10:21** 同样事务执行（账本 `applied_at` 已按真实时间回填）；
> - 两环境账本同步纠偏：`web_system` 里错位的 `0006_rename` 行删除、改记到 `web_system_deploy`（`web_system` 29→28 / `deploy` 4→5）。
>
> ⇒ 截至 **2026-12-07 10:37：dev 已生效、prod 已生效**；唯一未生效的是**本机**（缺目标表 `deploy_pipeline_templates`，见 §5 第 4 条）。
> ⇒ 本次订正**未复测**三环境现值（任务边界：不连库），如需确认按 §6 复跑。
> ⇒ 教训：**「至今」必须有明确时点**，否则一句话会随事实变化而自动变成假的 —— 这正是本条被写成「事实」然后被引用出去的原因。

| 表（`web_system_deploy`） | dev | prod |
|---|---|---|
| `deploy_modules`（`key='mini-contract'`） | 1 | 1 |
| `deploy_module_stage_commands`（`module_key`） | 1 | 1 |
| `deploy_pipelines`（`module_key`） | 1 | 1 |
| 其余 12 张关联表 | 0 | 0 |

与 `docs/development/miniprogram-follow-ups.md` 的 **T1「执行 migrations/0006」⬜ 未执行**（2026-09-20 登记）在**当时**一致 —— 但该登记**已过期**：dev / prod 已于 2026-12-07 10:21 / 10:31 执行（见本节订正段）。那份 follow-ups 本次未同步修改（另一文件，超出本 PR 范围）。

## 4 本次改动

**范围：只加一行注释，不动 SQL 正文。**

```diff
+-- @database web_system_deploy
 -- 0006 小程序模块改名：mini-contract → kedou-ai-minigram（科豆 AI 小程序）
```

**微调豁免**：本改动本身零行为变化 —— 注释行不会被 `mysql` 执行；`0006` 在 dev / prod 均已在 `schema_migrations` 记账（重跑会跳过）。改的是「未来新环境从零跑时落在哪个库」，不改任何现存环境的结构或数据。

> 🔴 **订正一（2026-12-07 10:3x，本文件初版写错过「本机无 `web_system_deploy` 库」）**：那句 **不成立**。本机该库存在且 **78 张表**【转述：初版订正时的实测记录，本次未复测】，`deploy_modules` 里也有 `key='mini-contract'`（`type='frontend'`）。真情况是：**本机 `deploy_pipeline_templates` 已不存在**。
>
> 🔴 **订正二（2026-12-07 二次订正 —— 本段原有四处数字/归因是错的，逐条留证见 §7）**：
>
> **a) 「正文第 35 行」→ 应表述为「第 5 条 `UPDATE` 语句」。** 行号会随文件头注释漂移，语句序号不会：
> - `deploy_pipeline_templates` 在**当前 `master` 是第 38 行**，在**加 `@database` 注解前的旧版（`402f6305^` / `c5737e44`）是第 35 行**【实测】；
> - 初版写「第 35 行」**当时就已不自洽** —— 初版与注解在同一个 PR（#765）落地，注解新增的 3 行头注释把该行推到了 38；
> - `0006` 正文共 **15 条 `UPDATE`**【实测：`grep -c '^UPDATE '` = 15】。
>
> **b) 「前 10 条 UPDATE 已执行、后 5 条未执行」→ 改为「前 4 条生效 / 后 11 条未执行」，并标【推理】。**
> - 断点在第 **5** 条（`deploy_pipeline_templates`），只可能有前 **4** 条生效；「前 10 条」要求中断在第 11 条（`config_items`），与本段自己写的断点**自相矛盾**。
> - **这是推理，不是实测**：`0006` 正文无 `START TRANSACTION`、无 `SAVEPOINT`【实测：`grep -ci "start transaction"` = 0】，批量模式无隐式回滚 ⇒ 第 5 条报错时前 1–4 条已各自提交。
> - **仓库里不存在任何中断后逐表 `COUNT(*)` 的输出**。要把它变成实测，只能中断后逐表 `SELECT COUNT(*) FROM <表> WHERE module_key='mini-contract'` 看哪几张已变 0。
> - ⚠️ dev / prod 已于 10:21 / 10:31 **整表执行完**，现在去那两处查会一律返回 0，**无法反推断点**；可复现场景只剩本机。
>
> **c) 改名归因不是 `0009`，是 p9 脚本。** 本段原写「早期已被改名成 `deploy_pipelines`」（未给归因还算安全），但 §5 第 4 条把它明确归给了 `0009` —— **误归因**。真相：`deploy_pipeline_templates → deploy_pipelines` 是 `archive/migrations/p9-rename-pipeline-tables.mjs` 的**双向 RENAME 后半段**，详见 §5 第 4 条。
>
> **d) 「本机全量迁移因此卡在 33/34」→ 指记账条数，不是进程停住。**
> - `33/34` = **本机 `schema_migrations` 33 条 vs 三库应记 34 条**（唯一缺 `0006_rename`）；依据 `/Users/geekwen/AiWorkspace/30-任务产物/2026-12-07-web_system三库连接方式摸底/迁移账收口-2026-12-07.md` §二（本机：记账 33 / 文件 33 / 未记账 1）。
> - 磁盘 `migrations/*.sql` 只有 **33** 个【实测：`ls migrations/*.sql | wc -l` = 33】，**不存在「第 34 个文件」**。
> - `apply-migrations.sh` 主循环的 `else` 分支只 `failed=$((failed+1))` 后 `continue`，`exit 1` 在全循环跑完后才判（`:186-192`）⇒ **跨文件不会停**，进程从未「卡住」。
> - 「单文件内遇错即停」成立：正文与记账 `INSERT` 拼进**同一条管道**喂给**单次** `mysql`（`:184`，`run_sql` 无 `--force`），非 tty 批量模式遇错即中止，记账 `INSERT` 走不到。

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
| 1 | ~~在 **prod** 真正执行 `0006`（改 3 行残留）~~ **已于 2026-12-07 10:31 执行完毕，本行状态过期**（见 §3 订正段；dev 10:21 亦已执行） | 原文当时未做，理由是「会让 `mini-contract` 在 prod 改名，属业务可见变更，需单独拍板」；该拍板当天已作出并执行 | 无需动作。若要复核，按 §6 复跑残留统计应为 0（本文件本次未复测） |
| 2 | `0006` 正文只改 `deploy_modules.key/name/dir/type` 与各表 `module_key`，**不改 `deploy_pipelines.key`/`name`/`id`** | 属执行范围问题，§4.1 已实测确认 | dev 现状已留 `key='mini-contract-dev'`、`name='mini-contract 发布'` 旧标识；如需彻底改名须另写一条迁移 |
| 3 | 另 19 个无注解但打主库的文件 | 无风险，逐个人工加注解收益低 | 下次触碰这些文件时顺手补，不单独立项 |
| 4 | `0006` 正文里的 `UPDATE deploy_pipeline_templates` —— **第 5 条 `UPDATE`**（当前 `master` 第 38 行；加注解前旧版第 35 行；正文共 15 条 `UPDATE`【实测】）。**引用时请用「第 5 条」而不是行号**，行号会随文件头注释漂移 | **改名归因订正：不是 `0009`。** <br>· **`0009` 全文 0 条 `RENAME` 语句**【实测：`grep -nE '^\s*(RENAME\|ALTER)'` 无命中】；`rename` 只命中 **2 行注释**，且注释自己就写着「已由 `archive/migrations/p9-rename-pipeline-tables.mjs` RENAME 成 `deploy_pipelines`（**2026-09-17**，晚于本文件）」。<br>· **`0009` 含 4 处 `information_schema`**【实测】：`:16` 注释 + `:56`/`:62`/`:70` 三处**防御性查询**（表在就改、不在就降级 `SELECT 1`）⇒ `0009` 是**防御**那次改名，**不执行**改名。<br>· 真改名的 `archive/migrations/p9-rename-pipeline-tables.mjs`（原 `scripts/migrations/`，`28c90da3`「归档历史迁移脚本并删除零引用调试脚本」移入 archive）是**双向 RENAME**：`:117 RENAME deploy_pipelines → deploy_pipeline_runs`、`:119 RENAME deploy_pipeline_templates → deploy_pipelines`【实测】⇒ **`deploy_pipelines` 这个名字 p9 前后指两张不同的表**（p9 前＝执行记录/发布单，p9 后＝流水线定义）。实体侧独立佐证【实测】：`deploy-pipeline-template.entity.ts:19 @Entity('deploy_pipelines')`、`deploy-pipeline.entity.ts:36 @Entity('deploy_pipeline_runs')`。<br>**中断后果**：本机该表不存在 ⇒ `ERROR 1146` 中断、记账不写；**前 4 条生效 / 后 11 条未执行属【推理】值**（正文无事务），**无任何 `COUNT(*)` 实测，勿当事实引用** | 三种处置，建议第 2 种：① 保持现状，只保证「按序号首次执行」的环境能跑；② 给该行加「旧表名存在才执行」的动态 SQL（改正文，需单独方案）；③ 本机永久跳过 0006 并在台账备注原因。**另加 ④（本次补）**：把「前 4 / 后 11」从推理升级为实测 —— 在本机把 `0006` 跑到中断，然后逐表 `SELECT COUNT(*) … WHERE module_key='mini-contract'` 取证（dev/prod 已整表执行完，查不出断点） |

## 6 复跑命令

```bash
# 逐文件核注解（输出无注解清单）
cd migrations && for f in *.sql; do grep -qm1 -E '^--[[:space:]]*@database[[:space:]]+' "$f" || echo "$f"; done | wc -l   # 修复后应为 23

# 残留统计（dev）
ssh ubuntu@175.27.189.123 'PW=$(grep -E "^DB_PASSWORD=" /data/web_system/.env | cut -d= -f2-); MYSQL_PWD="$PW" mysql -h127.0.0.1 -uroot -N -e "select (select count(*) from web_system_deploy.deploy_modules where \`key\`=\"mini-contract\"), (select count(*) from web_system_deploy.deploy_pipelines where module_key=\"mini-contract\")"'
```

## 7 修订记录（2026-12-07 二次订正）

> **为什么有这一节**：本文件初版把「实测 / 推理 / 转述」三类混在一起写，已被下游当成事实引用过两轮、并各自踩错一遍。本节只记录**已证实的四处**订正，逐条给「原文 → 改后 → 依据（命令 + 输出摘要）」，让下一个人**不必重跑就能复核**。
>
> **标注约定（本节起用）**：
> - `【实测】`＝ 本次亲手跑命令复现，输出摘在依据栏；
> - `【转述】`＝ 引用他人产物/台账，**本次未自己复测**；
> - `【推理】`＝ 由已证实事实推出，**本身没有直接观测**。**`【推理】` 不得被后续文档当断言引用。**
>
> **本次未复核的范围（照实说）**：§1–§6 中**未标来源**的其余数字（含 §2 的 9/19/5 分类、§3 残留表、§4.1 dev 单跑表、§6 复跑命令）**本次均未重新取证**，沿用初版口径。**不要因为本文有了 §7 就以为全篇已被复核。**

### 7.1 ① 「前 10 条已执行、后 5 条未执行」→「前 4 条生效 / 后 11 条未执行【推理】」

- **原文**（§4 订正段、§5 第 4 条）：「在本机跑 `0006` 会在正文第 35 行 `UPDATE deploy_pipeline_templates` 处报错中断（**前 10 条 UPDATE 已执行、后 5 条未执行**）」
- **改后**：「中断在**第 5 条 `UPDATE`**⇒ **前 4 条生效 / 后 11 条未执行【推理】**」，并注明「无 `COUNT(*)` 实测，勿当事实引用」+ 给出升级为实测的办法
- **依据**：

  ```
  $ grep -c '^UPDATE ' migrations/0006_rename_mini_contract_to_kedou_ai_minigram.sql
  15                                          ← 正文共 15 条 UPDATE

  $ awk '/^UPDATE /{n++; printf "%2d) L%-3d %s\n", n, NR, $2}' migrations/0006_...sql
   1) L27  deploy_modules                   ← 第 1 条
   2) L35  deploy_deployments
   3) L36  deploy_module_stage_commands
   4) L37  deploy_pipelines
   5) L38  deploy_pipeline_templates        ← 坏表在这（第 5 条）
   6) L39  deploy_canary_rules
   ...（略）
  15) L56  deploy_environments
  ```

  **矛盾是原文档内部的，不需要连库就能证伪**：断点在第 5 条 ⇒ 只可能有前 4 条生效；「前 10 条」要求中断在第 11 条（`config_items`）。原文同一句话里「第 35 行」与「前 10 条」不能同时为真。
- **附带修掉的行号隐患**：原「第 35 行」在**当时**就已过期 —— 初版文档与 `@database` 注解在同一个 PR（#765 / `402f6305`）落地，注解新增 3 行头注释把该行推到了 38：

  ```
  $ git show 402f6305^:migrations/0006_...sql | grep -n 'deploy_pipeline_templates'
  35:UPDATE deploy_pipeline_templates     SET module_key = ...
  $ grep -n 'deploy_pipeline_templates' migrations/0006_...sql      # 当前（含注解）
  38:UPDATE deploy_pipeline_templates     SET module_key = ...
  ```
  ⇒ 改后一律以**语句序号**为主键，行号仅作附带信息（行号还会再漂：见 §7.7 遗留 2）。
- **「无事务」这一半是实测**：
  ```
  $ grep -cin "start transaction\|information_schema\|PREPARE\|IF EXISTS" migrations/0006_...sql
  0
  ```
- **为什么只能标【推理】**：全仓（`docs/` + `30-任务产物/`）检索不到任何「中断后逐表 `COUNT(*)`」的输出。且 dev(10:21)/prod(10:31) 已整表执行完，现在回去查恒为 0，**反推不出断点**。

### 7.2 ② 「`0009` 已把它 RENAME 成 `deploy_pipelines`」→「p9 脚本双向 RENAME；`0009` 是防御」

- **原文**（§5 第 4 条）：「`0009` 已把它 RENAME 成 `deploy_pipelines`」
- **改后**：「真改名者是 `archive/migrations/p9-rename-pipeline-tables.mjs`，**双向** RENAME：`deploy_pipelines → deploy_pipeline_runs`、`deploy_pipeline_templates → deploy_pipelines`；`0009` **0 条 RENAME 语句**，它用 4 处 `information_schema` **防御**那次改名」
- **依据**：

  ```
  $ grep -nE '^[[:space:]]*(RENAME|ALTER)' migrations/0009_pipeline_vars_and_template_env.sql
  (无输出，exit=1)                    ← 0009 没有任何 RENAME/ALTER 语句

  $ grep -in "rename" migrations/0009_pipeline_vars_and_template_env.sql
  51:-- ⚠️ 改名事实：deploy_pipeline_templates 已由 scripts/migrations/p9-rename-pipeline-tables.mjs
  52:--    RENAME 成 deploy_pipelines（2026-09-17，晚于本文件）。若硬写旧表名会 ERROR 1146，
                                      ← 仅 2 行注释；且注释本身就指明了 p9

  $ grep -c information_schema migrations/0009_pipeline_vars_and_template_env.sql
  4
  $ grep -in information_schema migrations/0009_...sql
  16:-- 幂等性：... 先查 information_schema 再 PREPARE      ← 注释
  56:  SELECT TABLE_NAME FROM information_schema.TABLES    ← 防御查询
  62:  SELECT COUNT(*) FROM information_schema.COLUMNS     ← 防御查询
  70:  SELECT COUNT(*) FROM information_schema.STATISTICS  ← 防御查询
  ```

  ```
  $ grep -n "RENAME TABLE" archive/migrations/p9-rename-pipeline-tables.mjs
  85:    await conn.query(`RENAME TABLE \`${src}\` TO \`${dst}\``);        # 备份表改名工具函数
  117:await conn.query('RENAME TABLE `deploy_pipelines` TO `deploy_pipeline_runs`');        ← 前半段
  119:await conn.query('RENAME TABLE `deploy_pipeline_templates` TO `deploy_pipelines`');   ← 后半段

  $ git log --oneline --diff-filter=R --follow -- archive/migrations/p9-rename-pipeline-tables.mjs
  28c90da3 chore(scripts): 归档历史迁移脚本并删除零引用调试脚本      ← 原 scripts/migrations/
  ```
- **为什么「一名两表」必须写明**：`deploy_pipelines` 在 p9 前＝执行记录、p9 后＝流水线定义。不写清这一层，读者会拿 p9 后的语义去读 p9 前的迁移（`0004` 那类）而得出反向结论。
- **独立第二条证据链**（不是同一处注释的自证，是 TypeORM 实体映射）：
  ```
  servers/deploy-console/src/entities/deploy-pipeline-template.entity.ts:19:@Entity('deploy_pipelines')
  servers/deploy-console/src/entities/deploy-pipeline.entity.ts:36:@Entity('deploy_pipeline_runs')
  ```
- **影响面提醒**：这个误归因已让下游把 `0009` 当「改名迁移」引用过一次（见 §7.6 交叉印证）。

### 7.3 ③ 「这个迁移至今没有在任何环境真正生效过」→ 加时点 + 来源 + 已被推翻

- **原文**（§3 首段末）：「也就是**这个迁移至今没有在任何环境真正生效过**」
- **改后**：「截至 **2026-12-07 10:37：dev 已生效（10:21）、prod 已生效（10:31）**；唯一未生效的是**本机**。原文该断言属初版结论，**已被后续处置覆盖**」+ 标【转述】+ 产物绝对路径 + 声明本次未复测
- **依据【转述】**：`/Users/geekwen/AiWorkspace/30-任务产物/2026-12-07-web_system三库连接方式摸底/prod执行0006与账本纠偏-回执-2026-12-07.md`
  - 时间栏：`2026-12-07 10:30–10:37`
  - prod：事务包裹执行 `0006`，`mysql_exit=0`；`deploy_modules` / `deploy_module_stage_commands` / `deploy_pipelines` 三处残留归零、`kedou-ai-minigram` 就位
  - 账本纠偏：`web_system` 里错位的 `0006_rename` 行删除、改记到 `web_system_deploy`（`web_system` 29→28 / `deploy` 4→5）
  - dev：`applied_at=2026-12-07 10:21`
- **连带改的两处（同一断言的下游）**：
  1. §3 末句「与 follow-ups T1⬜ 未执行 一致（2026-09-20 登记，至今未做）」→ 标为「当时一致，已过期」；
  2. §5 第 1 行「在 **prod** 真正执行 `0006`」→ 加删除线并标「已于 10:31 执行完毕，本行状态过期」。
     若只改 §3 而留着 §5 第 1 行，会立刻造出一个新的内部矛盾 —— 这正是本文原来的病，不能一边修一边复发。
- **⚠️ 为什么不敢直接写「已生效」了事**：本次任务边界是**不连库**，所以 10:21/10:31 只能是【转述】。真要变【实测】，须按 §6 复跑（本次不做）。
- **这一条最危险的原因**：它是最像「客观事实」、最容易被整句抄走的一条。

### 7.4 ④ 「本机全量迁移卡在 33/34」→ 是记账条数，不是进程停住

- **原文**（§4 订正段末）：「本机全量迁移因此**卡在 33/34**」
- **改后**：「`33/34` = **本机 `schema_migrations` 33 条 vs 三库应记 34 条**（唯一缺 `0006_rename`）；磁盘只有 **33** 个 `.sql`，**不存在「第 34 个文件」**；跨文件**不会停**」
- **依据**：

  ```
  $ ls migrations/*.sql | wc -l
  33                        ← 磁盘文件数；没有「第 34 个文件」
  ```

  `/Users/geekwen/AiWorkspace/30-任务产物/2026-12-07-web_system三库连接方式摸底/迁移账收口-2026-12-07.md`：
  - 首段：「prod 与 dev 已收口到 **33/33 文件全记账**…；**本机 33/34**，唯一留白 `0006_rename`」
  - §二 表格：本机 `记账条数 33 / 文件数 33 / 未记账 1`；prod/dev `记账条数 34 / 文件数 33 / 未记账 0`
  - §二 注：`记账 34 > 文件 33` 是因 `0009` 跨库双记
  ⇒ `33/34` 是**记账条数比**，不是进度条、不是进程状态。

  ```
  $ awk 'NR>=184 && NR<=193 {printf "%d: %s\n", NR, $0}' scripts/apply-migrations.sh
  184:  if { cat "$f"; printf "\nINSERT INTO schema_migrations(...) ..."; } | run_sql "$db" >/tmp/migrate-out.txt 2>&1; then
  185:    applied=$((applied+1)); log "已应用: $name → $db"
  186:  else
  187:    failed=$((failed+1)); warn "应用失败: $name → $db"; tail -5 /tmp/migrate-out.txt | sed 's/^/    /'
  188:  fi
  189: done
  191: log "完成：应用 $applied 个 / 基线记账 $baselined 个 / 跳过 $skipped 个 / 失败 $failed 个"
  192: [ "$failed" -gt 0 ] && exit 1
  ```
  - **跨文件不停**：`else`（`:186-188`）无 `break`/`exit`，只 `failed++` 后继续循环；`exit 1` 在 `done`（`:189`）之后（`:192`）。⇒ 「进程卡在第 34 个文件」这件事**从未发生**。
  - **单文件内会停**：正文与记账 `INSERT` 拼进**同一条管道**喂给**单次** `mysql`（`:184`），`run_sql` 调用**无 `--force`**（`grep --force` 无匹配）⇒ 非 tty 批量模式遇错即中止，记账 `INSERT` 走不到。这就是「不记账」的机理。
  - 两种「卡」必须分开说，否则读者会以为是脚本 bug 或需要用 `--force` 绕过。

### 7.5 存疑但**未改**（超出本 PR「只修四处」的范围）

| # | 位置 | 复核结论 | 处置 |
|---|---|---|---|
| 1 | §2 表末行：`0004_mcp_jobs` 非缺陷，依据「同上，建/改 `web_system.deploy_pipelines`」 | **该依据不成立**：`0004` 正文只有 `CREATE TABLE IF NOT EXISTS mcp_jobs`，`deploy_pipelines` 仅出现在注释 `:9`（「deploy_pipelines / agent_run，本表只做路由」）。判定「非缺陷」的结论可能仍对，但**给的理由是错的** | **存疑，未改**。改它要重判 §2 整张表，不属本 PR 范围 |
| 2 | §2 表「有注解 9」 | 当前实测为 **10 有注解 / 23 无注解**（`0006` 在本文件 §4 里刚被加了注解，§2 未同步）。§6 注释「修复后应为 23」**是对的** | **存疑，未改**（低危，属「复查基线 vs 修复后现状」口径混用） |
| 3 | §6 第 1 条命令 `cd migrations && …` | 前缀 `cd migrations` 在仓库根下成立，但它与第 2 条 `ssh …` 之间无 `cd -`，连续粘贴会错目录 | **存疑，未改**（可复跑性瑕疵） |

### 7.6 交叉印证：这四处不是我一个人算出来的

开工后才发现队内已有多人独立踩到同样的坑且结论一致 —— 这反过来印证了「不改源头」的代价：

| 来源 | 独立得出的同一结论 |
|---|---|
| `30-任务产物/2026-12-07-并发写者识别/01-执行记录.md` §13.1 / §17 | 「前 10 条已生效、后 5 条未执行」系照抄 #766，已订正为 4/11；并指出 #766 自身算术矛盾 |
| `30-任务产物/2026-12-07-发布清单与回滚预案/01-执行记录.md` B4（含 v7/v9 修订） | 「10/5 来自 #766，而该文档自身算术不自洽」；「4/11 属推理，`deploy_pipeline_templates` 是第 5 条：`c5737e44:35` / `5438dea7:38`」；v7 独立指出 `apply-migrations.sh:186-188` 无 `break` ⇒ 跨文件不停 |
| `30-任务产物/2026-12-07-0006迁移防御修复/01-执行记录.md` | 同样按「第 38 行是第 5 条」处理，并按此设计动态选表方案 |

⇒ 本 PR **未新增实测**，只是把已成立的三方共识**落回被引用的源头**。不做的代价是：下游会继续重新踩一遍、再各自订正一份，而源头一直留着错数字。

### 7.7 遗留（与 §5 并列，不覆盖 §5）

1. **①仍是推理，且可能已无法用 `COUNT(*)` 定案**：dev/prod 已整表执行完 ⇒ 现在查恒为 0，反推不出断点。可复现场景只剩**本机**（`0006` 未记账、目标表缺失）。而「在本机把 `0006` 跑到中断」是**写操作**，超出本次任务边界。建议单独立项，在可写本机库的会话里做完后**直接回填 §5 第 4 条**。
2. **行号会再漂一次**：`fix/migration-0006-dynamic-table`（`c54cb7f0`）已把 `0006` 改为动态选表（`+33 / -1`）。该 PR 合入后 `38` 这个数字将失效 —— 这也是本文改为「以语句序号为主键」的原因；合入后仍需复核 §5 第 4 条一次。
3. `docs/development/miniprogram-follow-ups.md` 的 T1 仍是「⬜ 未执行」，已过期；本次未改（另一文件）。
