# 记账小程序 · 交互原型稿 v2 · 设计决策记录

> 原型稿：`docs/ui/prototypes/ledger-minigram-原型稿-2026-12-09-v2.html`
> 责任：rd-engineer（G0 原型门收尾：P2 修复 + 原型落位 + 凭证落位）· 2026-12-09
> 口径：本地原型定版 / 凭证落位；数据全 mock、不接真实接口、不发布、不 commit。
> 本稿为 v2 定版：在 301 出稿 + 307 旧稿重出的 14 屏原型基础上，仅修 P2-1（keydown 让行），其余 UI/文案/屏/锚点一律不动。

---

## 凭证（R11 门禁）

- `Proto: cad0a530f17b95984b8b846ae7ef7c9f4ea00449`
- `Design: pass`

> sha 口径如实标注：该 sha = 落位原型稿文件（v2）的 sha256 前 40 位（门禁 R10 `^Proto:` 后 `[0-9a-fA-F]{7,40}`）。本单 U-1/U-4 不 commit，故 sha 现指向**原型稿文件指纹**，尚非「已落库 commit 祖先」；将来正式 commit 时须按门禁让该 sha 成为 v2 原型稿 commit 祖先（本单不代做）。
> 完整 sha256：`cad0a530f17b95984b8b846ae7ef7c9f4ea004497a64b514987270613aa29634`；文件 md5 `b8fbec2e2aa032d2cd2afe20e7311971`（1780 行 / 现取）。修前 md5 `f7b86fa19d6eab44ca65b22e5419b408`（1778 行），sha 变化因 P2 修复，属预期。

---

## 回执摘要

- **一句话结论**：G0 原型 v2 完成 P2-1 修复后本地定版，落统一原型目录 `docs/ui/prototypes`，按 301 先例取 `Proto:cad0a530f17b95984b8b846ae7ef7c9f4ea00449` + `Design: pass` 双凭证，R11 P0 卡点解除，供 L-3 前端编码放行；本单 U-1/U-4 只本机、不 commit、不 build、不发布。
- **原型落位**：`/Users/geekwen/workspace/web_system/docs/ui/prototypes/ledger-minigram-原型稿-2026-12-09-v2.html`（1780 行 / md5 `b8fbec2e2aa032d2cd2afe20e7311971` / sha256 前 40 `cad0a530f17b95984b8b846ae7ef7c9f4ea00449`）。新文件名，避开 301 作废稿 `ledger-minigram-原型稿-2026-12-09.html`（**未覆盖、未改**；该 v1 稿已于 **2026-12-10 删除**，从未入库）。
- **双凭证**：`Proto: cad0a530f17b95984b8b846ae7ef7c9f4ea00449`；`Design: pass`（本文件文首 + 实施记录 `312-…-rd-engineer.md` 回执摘要）。
- **P2 修复**：`document.addEventListener('keydown', …)` handler 首行加可编辑元素让行判定（`e.target.isContentEditable` 或 `matches('input,textarea,[contenteditable="true"]')`），命中即 `return`；仅此一处（+2 行），5 处 `contenteditable="true"` 备注/金额框内按 `h`/方向键不再误收面板/误跳屏。改动唯一性已证（删新增 2 行后 md5 精确回到 `f7b86fa1…`、行数回到 1778）。
- **复验**：`check-demo-panel.mjs` EXIT=0 + 两 JS 块 `node --check` rc=0 + 14 屏双向差集漏项/幽灵项=0 + V9a 精确 4 串=0（宽词族仅「清掉」×2，为 L596/L1534 JS 卫兵注释「不清掉」，309 已判读、无回归）+ 零明文 5 类各 0。
- **回执摘要位置**：本文件文首 `## 回执摘要`；同步写入实施记录 `30-任务产物/2026-12-07-记账产品本地部署/312-G0原型定版与凭证落位-rd-engineer.md` 文首。

---

## 一、定版基线（继承 301 / 307，非本单重新设计）

- **目标端**：微信小程序（宿主 `apps/kedou-ai-minigram`，原生小程序 TS），单稿单主目标端，不混壳、不做跨端响应式、不产出 WXML/WXSS；HTML 模拟壳画宿主元素（状态栏 / 导航栏胶囊占位 / 自定义 TabBar / 下拉刷新与触底按钮标注）。
- **信息架构 · 14 屏**：`discover`/`card`/`confirm`/`confirm-month`/`confirm-nodate`/`record`/`recognizing`/`multi`/`fail`/`auth`/`privacy`/`unavailable`/`expired`/`manual` 等；DOM `class=screen` 14 个 id 与注册表 `el:` 14 项一一对应（双向差集空）。每入口可达、有返回路径；「我的」TabBar 为宿主已有页，点击给 Toast 标注不做死链。
- **6 条 P0（C1/C2/C3/C4/D1/E1）+ 表 A（T1/T2/T4/T5/T6/T7/T8）**：经 309 独立质检逐条落地——C1 语音 8 屏恢复、C2 kedou 宿主、C3 旧稿只读另起、C4 确认卡半屏抽屉、D1 归档只列建议未擅动、E1 以旧稿重出；T1 半屏抽屉、T2 删本地临时文件/自动重传负向承诺（恢复路径=重说/手输）、T4 批量入口 S5、T5 data-anno 六类+新增 5 共 12 处、T6 分类走字典 `window.__LEDGER_CATS__`、T7 不补 PATCH/DELETE、T8 3 批。原设计取舍细节见同目录 `ledger-minigram-设计决策记录.md`（301 出稿版）。
- **状态矩阵**：逐屏分支块（`.only-initial/.only-loading/.only-success/.only-empty/.only-error`）；角色维度 `member`/`guest`（401 login-gate 兜底）。

## 二、P2 修复与复验（本单唯一代码改动）

| 项 | 内容 |
|---|---|
| 缺陷来源 | 309 判据 5 / P2-1（演示控件层，不阻断）：全局 `keydown` 未对 `contenteditable` 输入框让行 |
| 反例复现 | 备注框（L679/775/879/1058 等 `contenteditable="true"`）内按 `h` → 演示面板收起；按 `→` → 跳屏并清空输入态 |
| 修复 | handler 首行加 `if (e.target && (e.target.isContentEditable \|\| (e.target.matches && e.target.matches('input,textarea,[contenteditable="true"]')))) return;` |
| 边界 | 仅此一处（+2 行）；不改业务代码、不动 S1–S5 ledger 改动、不改其他原型文件、不改 env/业务库/台账/冻结稿 |
| 复验结论 | 机检 EXIT=0 / 两 JS 块 rc=0 / 14 屏差集空 / V9a 精确 4 串 0 / 零明文 5 类 0；309 PASS 判定保持，无 P0/P1 回归 |

## 三、口径与遗留

- **U-1/U-4**：只本机本地；dev/prod 不发布、不 invoke 发布 MCP、不 git 写（不 commit/add/push）、不 build、不 dist 软链、不 pm2、不改 env/网关、不写业务库/台账/他人产物、不起停服务；口令/token 零明文。措辞只写「本地原型定版 / 凭证落位」，不写上线/发布/验收。
- **遗留**：原 301 记录标注的 L1–L5 演示层遗留项与归档动作归属（只列建议未擅动）维持原状，不在本单范围；↳ 该归属**已由用户 2026-12-10 拍板为删除**（不进 `_archive/`）；`D1` 的「归档 `_archive/`」建议未被执行，`README §0.6`「旧版直接删、不建 `_archive/`」为现行口径；sha 现为文件指纹、非 commit 祖先，正式 commit 时须让该 sha 成为 v2 原型稿 commit 祖先（本单不代做）。
