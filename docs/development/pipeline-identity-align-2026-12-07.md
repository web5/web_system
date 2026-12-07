# pipeline 自身标识对齐（0006 收尾）· 0031

- 日期：2026-12-07
- 台账：`9481`（P2，原登记为「0006 只改 module_key，pipeline 自身 id/key/name 仍是 mini-contract」）
- 结论：**这不是新需求，是 0006 没改完** —— 0006 把 `deploy_modules.key` 改成了 `kedou-ai-minigram`，但 `deploy_pipelines` 那一行的 `id / key / name` 仍是 `mini-contract*`。补一个 0031 把它改齐。

## 一、为什么单独写一条迁移，而不是改 0006

| 做法 | 问题 |
|---|---|
| 直接改 `0006` 正文 | 0006 在 dev / prod **都已记账**（`web_system_deploy.schema_migrations`），改历史迁移 = 已应用环境永远不会重跑，只有新环境拿到新逻辑 ⇒ 双形态 |
| 手工 UPDATE 生产库 | 无账可查，下一个人重放 0006 时会以为「改名已做」；且 prod 变更无脚本留痕 |

⇒ 按迁移纪律：**历史迁移只加注释（PR #765 已做），行为变更写新文件**。

## 二、影响面（prod 2026-12-07 全库扫描，不是抽样）

扫法：`information_schema.columns` 取 `web_system_deploy` 所有字符列，逐列 `LIKE '%mini-contract-dev%'`，只打印 >0 的。

| 表.列 | 行数 | 性质 |
|---|---|---|
| `deploy_pipelines.id` | 1 | 主键本身 |
| `deploy_pipelines.key` | 1 | 产物命名空间 slug |
| `deploy_pipeline_vars.pipeline_id` | **6** | 变量（3×PROD_* + 3×PUBLISH_*） |
| `deploy_pipeline_step_commands.template_id` | **3** | 步骤命令挂载点 |
| `deploy_approvals / deploy_pipeline_steps / deploy_release_events / deploy_release_locks` | 0 / 0 / 0 / 0 | 有列无数据 |

代码侧：`grep -rn "tpl-mini-contract-dev\|mini-contract-dev"` 在 `*.ts/*.js/*.json/*.vue/*.sql` 内**零命中**（排除 node_modules / dist）⇒ 无硬编码要同步改。

## 三、目标值

| 列 | 旧 | 新 | 依据 |
|---|---|---|---|
| `id` | `tpl-mini-contract-dev` | `tpl-kedou-ai-minigram-dev` | 同表其余行均为 `tpl-<module>-dev` |
| `key` | `mini-contract-dev` | `kedou-ai-minigram-dev` | `varchar(32)`，20 字符，装得下；其余行为 `<module>-dev` |
| `name` | `mini-contract 发布` | `kedou-ai-minigram 发布` | 其余行为 `<module> 发布` |

`UNIQUE(module_key, name)` 不会冲突：`module_key='kedou-ai-minigram'` 只有这一行。

## 四、风险与前置判断

| 风险 | 判断 |
|---|---|
| 改主键 `id` 断掉引用 | 已逐表查：4 张引用表各 0 行；子表先改、主表后改（无 FK，顺序纯为减少中间态可见性） |
| 改 `key` 断掉「按 key 寻址的历史产物」 | 该模块 `deploy_deployments` **0 行**（从未发布过），不存在历史产物路径 |
| `builtin=1` 不可改名 | 该行 `builtin=0` |
| 与 0006 竞态 | 0006 已执行完毕且已记账，不存在并发 |

## 五、执行顺序

1. dev：`bash 01-0031-apply.sh dev verify` → `bash 01-0031-apply.sh dev`
2. prod：`bash 01-0031-apply.sh prod`
3. 两边终态应完全一致（见脚本末尾期望输出）

## 六、回滚

脚本自动把 `deploy_pipelines / deploy_pipeline_vars / deploy_pipeline_step_commands` dump 到
`30-任务产物/2026-12-07-web_system三库连接方式摸底/backup-0031-<env>-2026-12-07/`。
反向 UPDATE 即可（旧值唯一可定位）；账本删 `0031_...` 那行。

## 七、这条迁移不解决什么

- 不解决 `0006` 在本机的中断（那属「旧表名在本机已不存在」，按 baseline 记账处理，见 `00-本机0006收口.sh`）
- 不解决 `deploy_pipeline_vars` 里存的 `PROD_*` / `PUBLISH_*` 变量内容是否该属于该 pipeline（本次只改 `pipeline_id` 指针，不动值）
