# 迁移文件库归属（`-- @database`）合规复查 · 2026-12-07

> 开关：CHANGELOG=off · HISTORY_NOTE=off · FAQ_KEEP=on
> 定位：按既有规则 C1 复查迁移文件的库归属声明，结论 + 本次修复范围 + 实测证据。
> **版本锚（重要）**：本文的「N 个迁移文件」一律指**审计基线 `5438dea7`** 上的 `migrations/*.sql` 数量 = **33**。`0031_rename_mini_contract_pipeline_identity.sql` 由 #774（`d04dcd72`）加入后当前为 **34**；本文正文若与 `ls migrations/*.sql | wc -l` 的现值不符，以**版本锚**为准，不要直接改数字。
> 规则真源：`docs/development/release-review-checklist.md` **C1**「迁移文件声明目标库：文件头须有 `-- @database <db>` 注解；未声明则落到默认库 → 跨库误写」；实现见 `scripts/apply-migrations.sh:91`。

## 1 为什么要复查

`scripts/apply-migrations.sh` 的目标库解析只有一条判据：

```bash
db="$(grep -m1 -E '^--[[:space:]]*@database[[:space:]]+' "$f" | awk '{print $3}')"   # 缺省 web_system
```

文件没写注解 ⇒ 一律打到 `web_system`。对「本来就打主库」的迁移无害；对「打 `web_system_deploy` / `web_system_knowledge`」的迁移就是**静默错库**——不报错、记账照记、数据在另一个库。

## 2 实测结果（33 个文件 · 审计基线 `5438dea7`）

| 分类 | 数量 | 文件 |
|---|---|---|
| 有注解 | 9 → **当前 11**【2026-12-07 复核，见 §7.5】 | 审计时 9 个：`0008`（knowledge）、`0009`/`0010_pipeline_task_states`/`0014_deploy_host_scope`/`0021`（deploy）、`0014_mp_account_phone_email`/`0029`/`0030`/`p27`（web_system）。<br>之后新增 2 个：`0006_rename`（本文 §4 加的，`web_system_deploy`）、`0031_rename_mini_contract_pipeline_identity`（#774 加入，`web_system_deploy`）⇒ **当前 11 个有注解**，完整清单见 §7.5 |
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
> - **prod 10:31** 执行 `0006`（`mysql_exit=0`），`deploy_modules` / `deploy_module_stage_commands` / `deploy_pipelines` 三处 `mini-contract` 残留归零、`kedou-ai-minigram` 就位；
> - **dev 10:21** 同样执行（账本 `applied_at` 已按真实时间回填）；
> - ⚠️ **「事务包裹」是执行者外层包的，不是 `0006` 的文件属性**：`0006` 正文 `grep -ci 'START TRANSACTION\|SAVEPOINT'` = **0**【实测】，`apply-migrations.sh:184` 也是 `cat "$f"` 整段送 `mysql` stdin、**不额外包事务**。写「`0006` 有事务」会让人误以为「第 5 条报错 → 前 4 条回滚」，而**事实是不会回滚** —— 这恰恰是「前 4 条能生效」的机理。原回执里的「事务包裹」指的是**人为外层包裹的处置方式**，不是文件自带。
> - ⚠️ **「残留归零」只对 `0006` 覆盖的 15 张表成立**，覆盖面外仍有 2 处缺口（**不能因此结论「已经干净了」**）：`deploy_environments.module_key='mini-contract'` dev **2 行** / prod **2 行**（孤儿行 `id=dev`/`id=prod`；`0006` 那条只 `REPLACE` 已废弃的 `ports` 列，**从不碰 `module_key`**）、`deploy_pipeline_runs.module_key='mini-contract'` dev **1/567** / prod **0/15**（`0006` 全文零提及该表，`deploy_pipeline_runs` 只在注释 L45 出现）。两处数字为【转述】`aud-tables` #18 连库实测。
> - 两环境账本同步纠偏：`web_system` 里错位的 `0006_rename` 行删除、改记到 `web_system_deploy`（`web_system` 29→28 / `deploy` 4→5）。
>
> ⇒ 截至 **2026-12-07 10:37：dev 已生效、prod 已生效**；唯一未生效的是**本机**（缺目标表 `deploy_pipeline_templates`，见 §5 第 4 条）。
> ⇒ **补充实测（三订加入，连库只读）**：上段原为【转述】。`aud-tables` 已独立连两库复核 —— dev `0006_rename` 记账 `@ 10:21:00`、prod `@ 10:31:00`，且 `deploy_modules` 的 `kedou-ai-minigram` 行 `updated_at` = dev `10:17:44` / prod `10:31:02`（证明 `:24` 真改到了行，不是只记账的空转）；两环境 15 张表残留计数全 0。产物：`/Users/geekwen/AiWorkspace/30-任务产物/2026-12-07-0006查库定案/01-执行记录.md`。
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
> **a) 「正文第 35 行」→ 应表述为「第 5 条 `UPDATE` 语句」，并绑定版本号。** 行号会随文件头注释和后续 PR 漂移，语句序号不会：
> - **审计基线 `5438dea7`**（本文所有分析的版本）：`0006` 正文共 **15 条 `UPDATE`**【实测：`grep -c '^UPDATE '` = 15】，`deploy_pipeline_templates` 是**第 5 条**，在 **L38**；加 `@database` 注解前的旧版（`402f6305^` / `c5737e44`）在 **L35**；
> - 初版写「第 35 行」**当时就已不自洽** —— 初版与注解在同一个 PR（#765）落地，注解新增的 3 行头注释把该行推到了 38；
> - 🔴 **该语句在 `b12908d0`（#772）之后已被重写为动态选表**（符号：`SET @tpl_table` 查 `information_schema.TABLES` + `SET @sql`/`PREPARE stmt`；写作时 `5a47b7da` 上位于 **L77–L87**），表缺失时降级为一条 `SELECT … AS migration_0006_warning` 而**不再报 `ERROR 1146`**；此时 `grep -c '^UPDATE '` 为 **14**（那条动态的不计入）。⇒ **本文接下来的 ① 描述的是 `b12908d0` 之前的历史版本；该错误路径自 `b12908d0` 起已不存在。**
> - ⚠️ **请按符号名检索，不要按行号检索**：`0006` 的行号到今天已经漂了**四次**（#765 注解 +3 行 → #772 动态选表 → #774 无 → **#778 补注释 +18 行**）。每次引用行号都会在下一次 PR 后失效，这是本文 ① 之外最容易被继承的坑。
>
> **b) 「前 10 条 UPDATE 已执行、后 5 条未执行」→ 改为「前 4 条生效 / 后 11 条未执行」，并且必须绑定环境。**
> - 断点在第 **5** 条（`deploy_pipeline_templates`），只可能有前 **4** 条生效；「前 10 条」要求中断在第 11 条（`config_items`），与本段自己写的断点**自相矛盾** —— 这一层是纯静态可证，无需连库。
> - **该分布只在「`deploy_pipeline_templates` 不存在」的库上成立。** 取自**影子库单文件重放**【实测，非本机真库】：`tester-replay` C2 格（本机 MySQL 8.4.0，fixture A = post-p9 只建前 4 张表、台账埋在 `web_system`、用带注解版 `0006`）→ `db` 解析为 `web_system_deploy`、`:178 already=0`、`ERROR 1146 at line 38`，**前 4 条落地（4/4 表 `mini-contract`→`kedou-ai-minigram` 实测）**、尾部记账 `INSERT` 未执行（新库 `schema_migrations` 建出空表 0 行）、15 条中**后 11 条未执行**。产物：`/Users/geekwen/AiWorkspace/30-任务产物/2026-12-07-0006重放实测/01-执行记录.md`。
> - 🔴 **dev / prod 实测「无半应用」，本条不适用于它们**【实测，连库只读】：两环境 **15 张表逐表 `SUM(col='mini-contract')` 全为 0**；原因是最关键的一条前提在两环境都**不成立** —— `deploy_pipeline_templates` **在 dev 和 prod 都存在**（dev `create_time=2026-09-29 10:05:32`，晚于 p9 的 09-17，是重建的；prod `2026-09-14 14:15:09`，**早于** p9，原物从未被腾空），表里唯一一行是 `module_key='*'` 的全局默认模板 ⇒ `WHERE module_key='mini-contract'` **命中 0 行、不报错**，`ERROR 1146` 的前提不存在。0006 在那两处是**跑到底**的（`deploy_modules` 的 kedou 行 `updated_at` = dev `10:17:44` / prod `10:31:02`，证明 `:24` 真改到了行）。产物：`/Users/geekwen/AiWorkspace/30-任务产物/2026-12-07-0006查库定案/01-执行记录.md`。
> - ⇒ **正确口径**：「前 4 / 后 11」= **『p9 已把 `deploy_pipeline_templates` 腾空』的库**（本机属此，影子库 fixture A 属此）上的分布；**不是 dev/prod 的现状**。`tester-replay` 亦已明确「落地几条取决于第一个缺失的表排第几，不能一律说前 4 条」。
> - 「无事务」这一半是实测：`0006` 正文无 `START TRANSACTION`、无 `SAVEPOINT`（`grep -ci "start transaction"` = 0），批量模式无隐式回滚 ⇒ 第 5 条报错时前 1–4 条已各自提交。这就是影子库看到「前 4 落地但记账为 0」的机理。
>
> **c) 改名归因不是 `0009`，是 p9 脚本。** 本段原写「早期已被改名成 `deploy_pipelines`」（未给归因还算安全），但 §5 第 4 条把它明确归给了 `0009` —— **误归因**。真相：`deploy_pipeline_templates → deploy_pipelines` 是 `archive/migrations/p9-rename-pipeline-tables.mjs` 的**双向 RENAME 后半段**，详见 §5 第 4 条。
>
> **d) 「本机全量迁移因此卡在 33/34」→ 指记账条数，不是进程停住。**
> - `33/34` = **本机 `schema_migrations` 33 条 vs 三库应记 34 条**（唯一缺 `0006_rename`）；依据 `/Users/geekwen/AiWorkspace/30-任务产物/2026-12-07-web_system三库连接方式摸底/迁移账收口-2026-12-07.md` §二（本机：记账 33 / 文件 33 / 未记账 1）。
> - 审计基线 `5438dea7` 上磁盘 `migrations/*.sql` 只有 **33** 个【实测：`ls migrations/*.sql | wc -l` = 33】，该时点**不存在「第 34 个文件」**。⚠️ 现值是 **34**（#774 加入 `0031`），所以现在跑同一条命令会得 34 —— 这正是本条要区分「记账条数」与「文件数」的原因：**`33/34` 里的 34 从来不是文件数**。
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
| 1 | ~~在 **prod** 真正执行 `0006`（改 3 行残留）~~ → **已发生**：`0006_rename` 记账 `web_system_deploy.schema_migrations @ 2026-12-07 10:31:00`；dev `@ 10:21:00` | 原文写作「待做 + 需单独拍板」；该拍板当天已作出并执行。**判据不是看记账行**（记账行可能是 `--baseline-through` 只记账不执行留下的），而是 `deploy_modules` 里 `kedou-ai-minigram` 行的 `updated_at`：dev **`2026-12-07 10:17:44`**、prod **`2026-12-07 10:31:02`**（该行 `created_at` 是 `2026-08-15`，说明是原地改名不是新建）⇒ `:24` 真改到了行。产物：`/Users/geekwen/AiWorkspace/30-任务产物/2026-12-07-0006查库定案/01-执行记录.md` §2.3 | 无需动作。复核口径已变：**不要用「记账行在不在」判断是否执行过**，用 `updated_at` + 15 张表残留计数。关于「基线记账路径是否走到过本文件」尚有一处口径分歧未定，见 §7.5 第 4 项 |
| 2 | `0006` 正文只改 `deploy_modules.key/name/dir/type` 与各表 `module_key`，**不改 `deploy_pipelines.key`/`name`/`id`** | 属执行范围问题，§4.1 已实测确认 | dev 现状已留 `key='mini-contract-dev'`、`name='mini-contract 发布'` 旧标识；如需彻底改名须另写一条迁移 |
| 3 | 另 19 个无注解但打主库的文件 | 无风险，逐个人工加注解收益低 | 下次触碰这些文件时顺手补，不单独立项 |
| 4 | **审计基线 `5438dea7` 上**：`0006` 正文里的 `UPDATE deploy_pipeline_templates` = **第 5 条 `UPDATE`**（L38；加注解前旧版 L35；正文共 15 条 `UPDATE`【实测】）。<br>🔴 **`b12908d0`（#772）已把该语句重写为动态选表**（`5a47b7da` 上 L77–L87，`SET @tpl_table` + `PREPARE`/`EXECUTE`，表缺失时降级为 `SELECT … AS migration_0006_warning`）⇒ **原 `ERROR 1146` 路径自 `b12908d0` 起已消失**，本行的缺陷是**历史状态** | **改名归因订正：不是 `0009`。** <br>· **`0009` 全文 0 条 `RENAME` 语句**【实测：`grep -nE '^\s*(RENAME\|ALTER)'` 无命中】；`rename` 只命中 **2 行注释**，且注释自己就写着「已由 `archive/migrations/p9-rename-pipeline-tables.mjs` RENAME 成 `deploy_pipelines`（**2026-09-17**，晚于本文件）」。<br>· **`0009` 含 4 处 `information_schema`**【实测】：`:16` 注释 + `:56`/`:62`/`:70` 三处**防御性查询**（表在就改、不在就降级 `SELECT 1`）⇒ `0009` 是**防御**那次改名，**不执行**改名。<br>· 真改名的 `archive/migrations/p9-rename-pipeline-tables.mjs`（原 `scripts/migrations/`，`28c90da3`「归档历史迁移脚本并删除零引用调试脚本」移入 archive）是**双向 RENAME**：`:117 RENAME deploy_pipelines → deploy_pipeline_runs`、`:119 RENAME deploy_pipeline_templates → deploy_pipelines`【实测】⇒ **`deploy_pipelines` 这个名字 p9 前后指两张不同的表**（p9 前＝执行记录/发布单，p9 后＝流水线定义）。实体侧独立佐证【实测】：`deploy-pipeline-template.entity.ts:19 @Entity('deploy_pipelines')`、`deploy-pipeline.entity.ts:36 @Entity('deploy_pipeline_runs')`。<br>**中断后果（必须绑环境）**：**仅当该库的 `deploy_pipeline_templates` 不存在**时 ⇒ `ERROR 1146`、**前 4 条生效 / 后 11 条未执行**。该分布已由**影子库单文件重放实测证实**（`tester-replay` C2：`ERROR 1146 at line 38`、4/4 表落地、记账 0 行）。<br>🔴 **dev / prod 不属该场景**【实测，连库只读】：15 张表残留全 0、`deploy_pipeline_templates` 两环境**都存在**（dev create `2026-09-29`、prod `2026-09-14` 早于 p9），表内唯一行 `module_key='*'` 命中 0 行不报错 ⇒ **0006 在 dev/prod 跑到底，无半应用** —— 两环境的正确结论是「**未发生中断**」，**不是**「断在第 5 条」。<br>⚠️ **但「15 表归零」≠「已经干净」**：`0006` 覆盖面外仍有 2 处 `mini-contract` 残留 —— `deploy_environments.module_key` dev 2 / prod 2 行（孤儿），`deploy_pipeline_runs.module_key` dev 1/567、prod 0/15（`0006` 零提及该表）。【转述 `aud-tables` #18】。 | ~~三种处置~~ → **②已由 #772 实施完毕**（动态选表 + 缺表降级），无需另开方案。<br>剩余可选：③ 本机若仍要跳过 `0006`，在台账备注原因。<br>**新建议**：① 复核 `deploy_pipeline_runs` 的 dev 1 行残留（`tester-replay`/`aud-tables` Q3）；② 若要重跑本机验证，「前 4 / 后 11」必须**在 `deploy_pipeline_templates` 缺失的库**上取，且「落地几条」取决于第一个缺的表排第几，不可一律套 4 |

## 6 复跑命令

```bash
# 逐文件核注解（输出无注解清单）
cd migrations && for f in *.sql; do grep -qm1 -E '^--[[:space:]]*@database[[:space:]]+' "$f" || echo "$f"; done | wc -l   # 修复后应为 23

# 残留统计（dev）
ssh ubuntu@175.27.189.123 'PW=$(grep -E "^DB_PASSWORD=" /data/web_system/.env | cut -d= -f2-); MYSQL_PWD="$PW" mysql -h127.0.0.1 -uroot -N -e "select (select count(*) from web_system_deploy.deploy_modules where \`key\`=\"mini-contract\"), (select count(*) from web_system_deploy.deploy_pipelines where module_key=\"mini-contract\")"'
```

## 7 修订记录（2026-12-07 · 二次订正 + 三订补环境限定）

> **为什么有这一节**：本文件初版把「实测 / 推理 / 转述」三类混在一起写，已被下游当成事实引用过两轮、并各自踩错一遍。本节逐条给「原文 → 改后 → 依据（命令 + 输出摘要）」，让下一个人**不必重跑就能复核**。
>
> **三轮修订的分界（很重要，别混读）**：
> | 轮次 | 时间 | 范围 | 触发 |
> |---|---|---|---|
> | 初版 | 2026-12-07 上午 | 复查本身 | — |
> | **二订** | 同日 | 只修**四处已证实错误**（①②③④） | 下游两次引用错误 |
> | **三订** | 同日 | 给 ① **补环境限定**；§5 第 1/4 行改「已发生/历史状态」；`@database` 注解清单升为**已复核**（§7.5.A） | `aud-tables` / `dbg-schema` 连库实测 + `tester-replay` 影子库实测 + #772/#774 合入 |
>
> **版本锚**：本文所有行号/文件数均指**审计基线 `5438dea7`**（`migrations/` 33 个 `.sql`，`0006` 15 条 `UPDATE`）。写作时的 `master` 是 `5a47b7da`（34 个文件、`0006` 14 条静态 `UPDATE`、动态段 L77–L87）。**两者不可混引**，见文首版本锚。⚠️ `0006` 的行号在本文件写下后仍漂过一次（#778 补注释 +18 行）⇒ **引用动态段请用符号名 `SET @tpl_table` / `PREPARE stmt`，不要用行号**。
>
> **标注约定**：
> - `【实测】`＝ 本次亲手跑命令复现，输出摘在依据栏；
> - `【转述】`＝ 引用他人产物/台账，**本次未自己复测**；
> - `【推理】`＝ 由已证实事实推出，**本身没有直接观测**。**`【推理】` 不得被后续文档当断言引用。**
>
> **本次未复核的范围（照实说）**：§1–§6 中**未标来源**的其余数字（含 §2 的 19/5 分类、§3 残留表、§4.1 dev 单跑表、§6 复跑命令）**本次均未重新取证**，沿用初版口径。**不要因为本文有了 §7 就以为全篇已被复核。**

### 7.1 ① 「前 10 条已执行、后 5 条未执行」→「前 4 条生效 / 后 11 条未执行」（**绑环境**）

- **原文**（§4 订正段、§5 第 4 条）：「在本机跑 `0006` 会在正文第 35 行 `UPDATE deploy_pipeline_templates` 处报错中断（**前 10 条 UPDATE 已执行、后 5 条未执行**）」
- **改后**（两轮）：第一轮改为「中断在**第 5 条 `UPDATE`** ⇒ **前 4 条生效 / 后 11 条未执行【推理】**」；第二轮（本文件 2026-12-07 三订）**再加环境限定** —— 该分布**只在「`deploy_pipeline_templates` 不存在」的库上成立**，且已由**影子库单文件重放实测证实**；**dev / prod 实测无半应用，不适用**。
- **依据（一）：语句序号与行号，纯静态**【实测】

  ```
  $ grep -c '^UPDATE ' migrations/0006_...sql
  15                                          ← 审计基线 5438dea7 上共 15 条 UPDATE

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

- **依据（二）：「前 4 落地 + 记账 0 行」已被影子库实测证实**【实测】

  > **适用范围（先读这句）**：本条**只回答「缺表分支被触发时，`0006` 会落地几条、记账写不写」这一个机制问题**；**不用于判定 dev / prod 的现状** —— 那两处的现状见**依据（三）连库实测**（结论是「未发生中断」）。
  > 为什么必须分开：dev / prod 的 `deploy_pipeline_templates` **都存在** ⇒ 缺表分支**永远走不到** ⇒ 连库直查只能得到「该分支未触发」，给不出「触发后会怎样」。两条证据是**分层**，不是重复叙事。

  `tester-replay` C2 格（本机 MySQL 8.4.0；fixture A = post-p9 只建前 4 张表、不含 `deploy_pipeline_templates`；台账埋在 `web_system`；用 `5438dea7` 带注解版 `0006`）：

  ```
  == db 解析: migration_db() => 'web_system_deploy'  →  实际连接: 'zzr_web_system_deploy'
  == :178 already=0      ← 判定库换成新库，查不到历史记账
  == :184 rc≠0
       ERROR 1146 (42S02) at line 38: Table '…deploy_pipeline_templates' doesn't exist
  after: deploy_modules.`key` = kedou-ai-minigram              ← 4/4 表已改
         schema_migrations 中含该文件名: 0                      ← 空表，记账 INSERT 未执行
  ```

  ⇒ 15 条中 **4 条落地 / 11 条未执行**、记账 0 行，三者同时成立。**「无事务」是机理**：`0006` 无 `START TRANSACTION`/`SAVEPOINT`（`grep -ci "start transaction"` = 0），mysql 批量模式逐条提交、遇错即止。产物：`/Users/geekwen/AiWorkspace/30-任务产物/2026-12-07-0006重放实测/01-执行记录.md`。

- **依据（三）：dev / prod 不属该场景 —— 实测「无半应用」**【实测，连库只读】

  | 观测 | dev | prod |
  |---|---|---|
  | 15 张表 `SUM(col='mini-contract')` | **全 0** | **全 0** |
  | `deploy_pipeline_templates` 是否存在 | **存在**（create `2026-09-29 10:05:32`，晚于 p9 09-17 ⇒ 重建） | **存在**（create `2026-09-14 14:15:09`，**早于** p9 ⇒ 原物从未腾空） |
  | 该表 `module_key='mini-contract'` 命中 | 0 行（唯一行是 `module_key='*'` 全局默认模板） | 0 行（同） |
  | `deploy_modules` kedou 行 `updated_at` | `10:17:44` | `10:31:02` |

  ⇒ **`ERROR 1146` 的前提（表不存在）在 dev/prod 都不成立**，0006 在那两处是**跑到底**的 ⇒ 正确结论是「**未发生中断**」。产物：`/Users/geekwen/AiWorkspace/30-任务产物/2026-12-07-0006查库定案/01-执行记录.md` §2。

  ⚠️ 「落地几条」不是常数：`tester-replay` 已明确**取决于「第一个缺失的表排第几」**，若缺的是第 3 张表则只落地 2 条。所以「前 4 / 后 11」是**特定 fixture 下的**取值，不可当通则。

  🔴 **「15 表归零」的三条必须一起写的边界**：

  | # | 边界 | 依据 |
  |---|---|---|
  | a | **归零只覆盖 `0006` 打到的 15 张表**，不等于「库已干净」 | 下面 b/c 两处残留就在覆盖面之外 |
  | b | `deploy_environments.module_key='mini-contract'`：dev **2 行** / prod **2 行**（孤儿行 `id=dev`/`id=prod`） | `0006` 那条（`UPDATE deploy_environments`，`5a47b7da` 上 L106–L108）**只** `SET ports = REPLACE(ports, …)` + `WHERE ports LIKE …`，**从不碰 `module_key`**【实测】 |
  | c | `deploy_pipeline_runs.module_key='mini-contract'`：dev **1 / 567**、prod **0 / 15**（dev 那行 `status=failed`、`version_tag='mini-contract-dev/6e7b2690'`） | `0006` 全文**零条**该表的 `UPDATE`；`deploy_pipeline_runs` 仅出现在**注释** L45（讲 p9 双向改名）【实测】 |

  ⚠️ **空表的读法**：`config_snapshots`（两环境 0 行）、`deploy_release_locks`（两环境 0 行）、prod `deploy_tasks`（0 行）的 `SUM()` 返回 **`NULL` 而非 0** —— 那是**空表**，不是脏数据，别在表里读成「查不到异常」。
  ⇒ 台账口径应写：**「`0006` 覆盖的 15 张表残留归零；覆盖面外 2 处缺口仍在」**，否则会得出「已经干净了」。b/c 的数字为【转述 `aud-tables` #18】。

- **依据（四）：`b12908d0`（#772）之后这条错误路径已不存在**【实测】

  ```
  $ grep -c '^UPDATE ' migrations/0006_...sql        # 写作时 master 5a47b7da
  14                                                  ← 那条动态的不再是静态 UPDATE
  $ grep -n "SET @db\|SET @tpl_table\|SET @sql\|PREPARE stmt" migrations/0006_...sql
  77:SET @db := DATABASE();
  78:SET @tpl_table := ( … information_schema.TABLES … )
  84:SET @sql := IF(@tpl_table IS NULL, … AS migration_0006_warning, CONCAT('UPDATE …'))
  87:PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
  ```

  ⇒ 表缺失时**降级为一条 SELECT 警告**，不再 `ERROR 1146`。**本文 ① 全节都是 `b12908d0` 之前的历史版本。**
  ⚠️ 上面这组行号（`77/78/84/87`）在写下的当天就已因 **#778** 从 `59/60/66/69` 漂移过一次 —— **引用时请用符号名 `SET @tpl_table` / `PREPARE stmt` 检索，行号只作辅助**。

- **附带修掉的行号隐患**：原「第 35 行」在**当时**就已过期 —— 初版文档与 `@database` 注解在同一个 PR（#765 / `402f6305`）落地，注解新增 3 行头注释把该行推到了 38：

  ```
  $ git show 402f6305^:migrations/0006_...sql | grep -n 'deploy_pipeline_templates'
  35:UPDATE deploy_pipeline_templates     SET module_key = ...
  $ git show 5438dea7:migrations/0006_...sql | grep -n 'deploy_pipeline_templates'
  38:UPDATE deploy_pipeline_templates     SET module_key = ...
  ```
  ⇒ 改后一律以「**版本号 + 语句序号**」为主键，行号仅作附带信息。这已经是**第三次**行号漂移（注解 +3 行、#772 重写），别再单靠行号引用。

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
- **改后**：「`33/34` = **本机 `schema_migrations` 33 条 vs 三库应记 34 条**（唯一缺 `0006_rename`）；审计基线 `5438dea7` 上磁盘只有 **33** 个 `.sql`，该时点**不存在「第 34 个文件」**；跨文件**不会停**」
- **依据**：

  ```
  $ git ls-tree 5438dea7 --name-only migrations/ | grep -c '\.sql$'
  33                        ← 基线时点磁盘文件数；没有「第 34 个文件」
  $ ls migrations/*.sql | wc -l                          # 现值（#774 已加入 0031）
  34
  ```

  ⚠️ **现值是 34，不要拿现值去否证「33」** —— 数字变的是文件数，`33/34` 里的 34 从来是**记账条数**。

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

### 7.5 已复核（本次升格）与存疑**未改**

#### 7.5.A 已复核并修正：`@database` 注解清单（3 个库 · 11 条）

**为什么这条必须升格为「已复核」**：注解数量不是统计问题 —— `migration_db()`（`:89-93`）用注解决定 `db`，而 `:178` 是在**那个 db 里**数 `schema_migrations` 的。所以「这个文件要不要重放」的**唯一开关就是注解**：注解在 A 库而台账在 B 库 ⇒ 判「未应用」⇒ 重放（影子库 C2 格已实测证实这条链）。

**当前实测清单**【实测，`for f in migrations/*.sql` + `grep -n -m1 -E '^--[[:space:]]*@database'` 逐文件扫】：

| # | 文件 | 注解行 | `@database` 值 |
|---|---|---|---|
| 1 | `0006_rename_mini_contract_to_kedou_ai_minigram.sql` | `:1` | `web_system_deploy` |
| 2 | `0008_knowledge_tables.sql` | `:9` | `web_system_knowledge` |
| 3 | `0009_pipeline_vars_and_template_env.sql` | `:1` | `web_system_deploy` |
| 4 | `0010_pipeline_task_states.sql` | `:1` | `web_system_deploy` |
| 5 | `0014_deploy_host_scope.sql` | `:1` | `web_system_deploy` |
| 6 | `0014_mp_account_phone_email.sql` | `:1` | `web_system` |
| 7 | `0021_pipeline_trigger_source.sql` | `:1` | `web_system_deploy` |
| 8 | `0029_daily_quotes.sql` | `:1` | `web_system` |
| 9 | `0030_daily_quotes_source_book.sql` | `:1` | `web_system` |
| 10 | `0031_rename_mini_contract_pipeline_identity.sql` | `:3` | `web_system_deploy` |
| 11 | `p27-tool-conversation-agent-id.sql` | `:1` | `web_system` |

⇒ **11 有注解 / 23 无注解，共 34 个文件**（`web_system_deploy` 6、`web_system_knowledge` 1、`web_system` 4；无注解回落 `web_system`）。
- 与 §2「有注解 9」的差：本文 §4 给 `0006` 加了 1 个；#774 加入的 `0031` 自带 1 个 ⇒ **9 + 2 = 11**。
- §6 第 1 条注释「修复后应为 23」**仍然正确**（33 − 10 = 23，34 − 11 = 23，两条路径同值）。
- ⚠️ 注意 `0008` 的注解在 `:9` 不在 `:1` —— 说明「注解在文件头第一行」是习俗不是约束；写检查脚本时**必须全文扫第一处命中**（`:90` 的 `grep -m1` 正是这么做的）。

#### 7.5.B 其他复核结论

| # | 位置 | 复核结论 | 处置 |
|---|---|---|---|
| 1 | §2 表末行：`0004_mcp_jobs` 非缺陷，依据「同上，建/改 `web_system.deploy_pipelines`」 | **该依据不成立**：`0004` 正文只有 `CREATE TABLE IF NOT EXISTS mcp_jobs`，`deploy_pipelines` 仅出现在注释 `:9`（「deploy_pipelines / agent_run，本表只做路由」）。判定「非缺陷」的结论可能仍对，但**给的理由是错的** | **存疑，未改**。改它要重判 §2 整张表，不属本 PR 范围 |
| 2 | ~~§2 表「有注解 9」~~ | **已复核并修正**，见上方 §7.5.A（现为 11） | ✅ 已改 |
| 3 | §6 第 1 条命令 `cd migrations && …` | 前缀 `cd migrations` 在仓库根下成立，但它与第 2 条 `ssh …` 之间无 `cd -`，连续粘贴会错目录 | **存疑，未改**（可复跑性瑕疵） |
| 4 | 「`0006_rename` 是否走过 `--baseline-through` 基线记账路径」 | **口径分歧，未能定论**。`team-lead` 复核给的机理是「`apply-migrations.sh:170` 的字典序比较把同号第二条排除在外」；但我实读代码后**复现不出该排除**：`:170` 是 `[ "$name" \< "$BASELINE_THROUGH" ] \|\| [ "$name" = "$BASELINE_THROUGH" ]`，`0006_rename…` 与 `0006_dict_tables` 都 `< 0030_daily_quotes_source_book.sql`，两者都会被覆盖。<br>另有反向证据：`迁移记账核对-17条与重放风险-2026-12-07.md`（08:37，早于 09:51 的 baseline）表格里 `0006_rename` 的 prod 记账位置已是 `web_system` ✅ ⇒ 该行**早于** baseline 就存在，baseline 最多是一次 `ON DUPLICATE KEY UPDATE applied_at=applied_at` 的**幂等空写**。<br>**能确定的**：最终账本位置是 `web_system_deploy`（10:31 纠偏后），且 `updated_at` 证明真执行过 | **未写入正文**。请 team-lead 决定是否采纳该机理；若采纳，建议附上 `apply-migrations.sh` 的实际执行日志而非代码推断 —— 这正是本文反复批评的「把推理写成事实」 |

### 7.6 交叉印证：这四处不是我一个人算出来的

开工后才发现队内已有多人独立踩到同样的坑且结论一致 —— 这反过来印证了「不改源头」的代价：

| 来源 | 独立得出的同一结论 |
|---|---|
| `30-任务产物/2026-12-07-并发写者识别/01-执行记录.md` §13.1 / §17 | 「前 10 条已生效、后 5 条未执行」系照抄 #766，已订正为 4/11；并指出 #766 自身算术矛盾 |
| `30-任务产物/2026-12-07-发布清单与回滚预案/01-执行记录.md` B4（含 v7/v9 修订） | 「10/5 来自 #766，而该文档自身算术不自洽」；「4/11 属推理，`deploy_pipeline_templates` 是第 5 条：`c5737e44:35` / `5438dea7:38`」；v7 独立指出 `apply-migrations.sh:186-188` 无 `break` ⇒ 跨文件不停 |
| `30-任务产物/2026-12-07-0006迁移防御修复/01-执行记录.md` | 同样按「第 38 行是第 5 条」处理，并按此设计动态选表方案 |

⇒ 本 PR **未新增实测**，只是把已成立的三方共识**落回被引用的源头**。不做的代价是：下游会继续重新踩一遍、再各自订正一份，而源头一直留着错数字。

### 7.7 遗留（与 §5 并列，不覆盖 §5）

1. **① 已从「推理」升为「实测，但绑环境」**（本文件三订）：影子库 C2 格实测证实「4 落地 / 11 未执行 / 记账 0 行」；同时 dev/prod 实测**无半应用**。⇒ 原遗留「只能在本机跑到中断才能取证」**已不需要** —— 影子库路径既免写真实库、又可重复（`tester-replay` 还做了 C2-rerun 两连跑）。但「落地几条」**不是常数**，取决于第一个缺失的表排第几。
2. ~~行号会再漂一次~~ **已发生并已处理**：`#772`（`b12908d0`）已合入 `origin/master`，`0006` 改为动态选表，静态 `UPDATE` 从 15 条降为 14 条。本文件已改为「版本号 + 语句序号」双主键，并在 §5 第 4 行标注「原 `ERROR 1146` 路径自 `b12908d0` 起已消失」。
3. `docs/development/miniprogram-follow-ups.md` 的 T1 仍是「⬜ 未执行」，已过期；本次未改（另一文件）。
4. **`0031_rename_mini_contract_pipeline_identity.sql` 的双库记账时间早于它进 `master`**：`aud-tables` 记录显示该文件在 dev `10:49:58` / prod `10:50:08` 已写入记账，而它由 #774（`d04dcd72`）才进 `master` ⇒ **存在「先执行后合入」的窗口**。本文只记录，不作判定（超出本文范围，建议由发布口径负责人定性）。
5. **`0006` 覆盖面外仍有 2 处 `mini-contract` 残留未处置**（见 §7.1 依据（三）边界表 b/c）：`deploy_environments.module_key` dev 2 / prod 2 行（孤儿行）、`deploy_pipeline_runs.module_key` dev 1 / prod 0 行。**`0006` 结构上改不到它们**（前者只改已废弃的 `ports` 列、后者全文零提及）⇒ 必读**另写一条迁移**，不是「重跑 0006」能解决的。建议归属：`aud-tables` 的 #18 口径 + 迁移作者。
