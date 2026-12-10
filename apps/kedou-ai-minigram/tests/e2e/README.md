# kedou-ai-minigram E2E 用例索引

基建：`@web-system/mp-e2e`（真源见 `packages/mp-e2e/README.md`）。运行：`pnpm test:e2e`。
验收/交付一律用 `pnpm test:e2e:strict`，SKIP 非 0 不算通过；普通 `test:e2e` 仅供本地开发看信号。

| 用例 | 文件 | 判据 | 说明 |
|---|---|---|---|
| A | cases/A-launch-home.js | 基建首条 | 启动落点 `pages/welcome/index/index`（= app.json pages[0]；冷启动恒落 welcome，无「已登录自动跳 chat」逻辑） |
| B | cases/B-ledger-e6.js（**已创建 · 9816 开工**） | 台账 9816 / E6 J6-b/c/d 回归 | ledger-e6 回归卡：6 步全手输 + `data` 断言（计数 +1 / 四项一致 / 退出重进仍在），0 步 BLOCKED。B1 登录态 / B2 记前 N / B3 手输出卡四项 / B4 记上了+toast 调用级旁证 / B5 记后 N+1+新行四项 / B6 同进程重进仍在。🔴 **J6-a（toast 本体）不在 E2E 范围**，必须真机人眼/录屏（见基建 README §⑤ 第 5 条）；本卡为**自动化断言级（devtools 非物理真机）**，只覆盖 J6-b/c/d，**不得据本卡关 `9786`/`9811`**。卡体：`apps/kedou-ai-minigram/tests/e2e/cases/B-ledger-e6.js` |

## 字母分配规则

- 字母 **per-app 独立计数**，按 A→B→… 追加，**不复用、不跳号**；同 app 内前缀唯一。
- 跨 app 引用用全限定 `<app>:<字母>`（如 `kedou:A`、`dachengzi:A`），避免两 app 的 `A` 撞名。
- 字母同时是文件名前缀（`cases/<字母>-<slug>.js`）与步骤号前缀（`<字母>1`、`<字母>2`…），保证「汇总输出 ↔ 卡 ↔ 文件」三方互查（基建 README 附录 A §3.1）。
- 步骤号从 1 连续编号，一个 `ctx.run('<字母><n> <名称>', fn)` 对应卡上一个步骤行。

## 防并发写卡撞字母四步（查索引 → 领字母 → 写卡 → 回登记）

1. **查索引**：写新卡前先 `git pull` + 读本表，确认当前最大字母（含「预留」行——预留也算已占用）。
2. **领字母**：在本表先占一行「**预留 <字母>（<slug>，认领人）**」——先占用者得；同批多人写卡按字母顺序认领，不得两人挑同一字母。
3. **写卡**：按已占字母写 `cases/<字母>-<slug>.js`，填测试用例卡（基建 README 附录 A），动作/断言只用 ctx API 白名单。
4. **回登记**：卡评审通过后把「预留」行改成正式登记（填判据溯源 + 说明），再提交；未评审通过不得私自跳过第 2 步直接占号。

## 已知限制

已知限制（automator 选择器边界、toast native 层不可达等）统一记在基建 README `## ⑤ 已知限制`，本仓库不再另立一份。
环境阻断态（`UNDETERMINED` / code 白名单 `41002`/`4040`/`4010`/`1146`）与 J6-a 调用级旁证不通过的规则，同见基建 README §④ / 附录 A §3.3。
