阻塞: 0
重要: 8
# 科豆小程序 · 手输页表单式 + 记账页对齐 · D2+D3 独立评审（2026-12-11）

对象：提交 `046cbdb7`（`feat/kedou-manual-form-20261211`）的 UI 变更面，共 5 块
目标端：微信小程序（品牌端）｜ 判据源：`docs/ui/design-system.md` §2/§3/§4/§5/§6/§7 + `ux-review-checklist.md` A–J
评审方：研发部产品设计师（独立评审方，盲审：先判据、后被审物）
报告绝对路径：`/Users/geekwen/workspace/web_system/docs/ui/reviews/kedou-manual-form-d2d3-20261211.md`

> 本报告同时覆盖 **D2（设计/原型合格性）** 与 **D3（实现一致性）** 两关。
> 原因：`scripts/redline/gates.yaml:491` 的 hint 写「`Design: pass`（D3 已过）」，
> 而 `docs/development/gates/01-日常使用.md:42` 写「S3.2 **D2 设计评审** → `C2 Design:`」、
> `specs/design-reviewer/design.md:98` 写「**D2** 原型/规格评审 → 报告落盘硬（CI R11 校验）」。
> 两说并存 ⇒ 本报告两关都判，任一方口径下都可引用。
>
> sha 口径订正（证据见 §未覆盖项 U6）：交付单称原型基准「4393 行，sha `dc9973af`」，
> 该值在本仓 `git cat-file -t dc9973af` 报 `Not a valid object name`；
> `046cbdb7:prototype/index.html` 的 blob sha = `a022a65d`，工作区文件 sha1 = `87ddfd57`，行数 4393 ✓。**行数对得上、sha 对不上**。

---

## 覆盖项

### D2 · 设计/原型合格性（判据 → 结论）

| # | 判据 | 结论 | 证据 |
|---|---|---|---|
| 1 | **A1 信息架构**：入口可达 + 返回路径 | ✅ 通过。手输从「首页同页 mode 切换」改为独立页，返回链 `manual → ledger` 为真页面栈 | `manual.ts:2-12`（改因）；`manual.ts:225` `wx.navigateBack({delta:1})`；`manual.json:2` `navigationBarTitleText:""`（不叠双标题） |
| 2 | **B1 主路径闭环** | ✅ 通过。填金额 → 选分类/方向/时间 → 提交 → toast「记上了」→ 返回首页 | `manual.wxml:28-99`；`manual.ts:201-229`；`ledger-manual-form.test.ts`（34 tests 全绿，见 §验证命令） |
| 3 | **B2 异常分支**（空/错/超时/无权限不吞错） | ✅ 通过。未登录整页墙、失败 5 档文案、金额非法就地红字 | `manual.wxml:11-17`；`manual.ts:235-246`；`manual.wxml:45` |
| 4 | **S5 无权限态**（显式说明 + 唯一出路，禁空白/静默隐藏） | ✅ 通过。`login-gate` 整页墙 + `.page.locked` 锁滚动，不放任「能填能点、提交才失败」 | `manual.wxml:11-17`；`manual.wxss:12` `.page.locked`；`manual.ts:104-118`（未登录零接口请求） |
| 5 | **S8 进行中**（锁重复提交 + 按钮 loading） | ✅ 通过。`recognizing` 双保险（前置 return + 文案「记上中…」） | `manual.ts:207`；`manual.wxml:99` |
| 6 | **D 段 主操作 ≤1** | ✅ 通过。全页唯一主操作 = 卡外 `.btn`；无第二个 primary | `manual.wxml:28-99`（卡内无按钮） |
| 7 | **F 段 触控基线** | ✅ 通过（且优于原型）。chip 26.4px→**44px**、按钮 42px→44px、输入壳 90rpx | `manual.wxss:31`（min-height 90rpx）、`:65`（chip min-height 88rpx）、`:78`（btn 88rpx） |
| 8 | **G4 品牌橙作文本色** | ✅ 通过（**原型此条不合格**）。实现按钮用 `--brand-txt` 深档而非裸 `--brand` | `manual.wxss:78`；对比度实测见重要-1 |
| 9 | **H1/H2/H5 文案** | ✅ 通过。按钮「记上了」动词收束、无敬语、9 个分类标签与字典逐字一致 | `services/ledger.ts:159-162`（餐饮/交通/购物/居家/娱乐/医疗/教育/人情/其他/工资）；原型 `:2471-2473` 同 9 字 |
| 10 | **H4 错误文案 = 问题 + 怎么办** | ✅ 通过。5 档失败文案均带出路；金额错误与原型逐字一致「金额要大于 0」 | `manual.ts:238-245`；`manual.wxml:45`；原型 `:2455` |
| 11 | **I 段 未定义项显式标注** | ✅ 通过（8 项未定义差异逐条在 wxml/ts 注释登记） | `manual.wxml:4-5`；`manual.ts:196-200` |
| 12 | **I5 端一致性 / 无 emoji / 无串壳** | ✅ 通过。原生导航栏、无 TabBar 混入、图标非 emoji（A3 把 🎤 换成 CSS 线条话筒） | `index.wxml:101-109`（`.fab` + `fab-mic` 线条话筒 + `aria-label="按住说话记账"`）；新增行 emoji 扫描 0 命中 |
| 13 | **X2 空态非一句灰字** | ✅ 通过（记账首页）。空态给「按橙钮说一句 / 手输试试 → 午饭三十五」+ 出路 | `index.wxml:80-86` |
| 14 | **Q1 单一进 list 入口** | ✅ 通过。hero 上的「全部 ›」已删，只留条目流底部 `.days-more` | `index.wxml:76`；`index.wxss:33-34` |

### D3 · 实现与原型一致性（逐元素映射，基准 = `prototype/index.html` `#screen-manual` `:2446-2493` + `#p-lg` CSS `:755/:907-914/:956-963`）

| # | 元素 | 原型口径（行号） | 实现口径（行号） | 一致性 |
|---|---|---|---|---|
| 1 | 表单结构 = 5 行「标签在上 + 输入壳在下」 | `:2450/:2458/:2464/:2468/:2476` `.form-row` | `manual.wxml:31/49/66/77/86` `.f-row` | ✅ 1:1 |
| 2 | 标签字号 + 间距 | `:956` 12px / margin-bottom 6px | `manual.wxss:25` 24rpx(=12px) / 12rpx(=6px) | ✅ 一致 |
| 3 | 输入壳高度 + 圆角 + 边框 | `:957` height 44px / radius 10px / 1px border | `manual.wxss:31` min-height 90rpx(=45px) / `--r-control`(12rpx) / 1rpx | ✅ 高度一致；圆角走档位（G7 允许） |
| 4 | 金额字号/字重 | `:2452` 内联 20px / 500 | `manual.wxss:47` 40rpx(=20px) / 600 | ✅ 字号一致；字重 500→600 仍在 E3 合法档 |
| 5 | 金额错误态（描红 + 输入框下红字） | `:2455`/`:963` `.msg` 12px `--danger` margin-top 6px | `manual.wxss:33-34/50` `--red` 24rpx padding-top 8rpx | ✅ 结构一致（文案逐字同） |
| 6 | 类型分段满宽 + 两颗等分 | `:2466` `.seg` 内联 `width:100%;margin:0`；`:907` 轨道 page-bg + padding 3px | `manual.wxss:53-55` width 100% / margin 0 / padding 4rpx / flex:1 | ✅ 一致 |
| 7 | 分类 chips **换行铺开**（非横滑） | `:912` `flex-wrap:wrap; gap:8px` | `manual.wxss:64` `flex-wrap:wrap; gap:16rpx` | ✅ 一致；`ledger-manual-form.test.ts` N2 守护（禁 `<scroll-view>`/`nowrap`/px 量纲） |
| 8 | 分类颗数由数据驱动（原型静态 9 颗是 demo） | `:2471-2473` 静态 9 颗 | `manual.wxml:80` `wx:for="{{chips}}"`，按 direction 过滤（收入 1 颗「工资」） | ✅ 优于原型（写死 9 颗会让收入态渲染支出类目 = 错数据） |
| 9 | 时间行（值 + `›` 可展开）+ 三快选 | `:2480-2488` | `manual.wxml:88-94`；`manual.wxss:72-75` | ✅ 1:1（候选 chip 上距 8px→16rpx 等值） |
| 10 | 提交按钮在卡片**之外** | `:2491`（`.card-white` 之后） | `manual.wxml:99`（`.card` 之外） | ✅ 1:1 |
| 11 | 备注 placeholder 文案 | `:2460` `data-placeholder="比如：午饭"` | `manual.wxml:57` `placeholder="比如：午饭"` | ✅ 逐字一致 |
| 12 | 备注长度上限 | `:2460` `data-maxlen="30"` | `manual.ts:37/165` `NOTE_MAX=30` | ✅ 一致 |
| 13 | 备注默认空（不回填 ASR 原文） | `:2462` 注释「不预填 ASR 原文」 | `manual.ts:74-83` `noteText: ''` | ✅ 一致 |
| 14 | 提交后不二次确认（用户自己填的） | `:2491` 直接 `saved()` | `manual.ts:196-200/221-225` 直接提交 + toast | ✅ 一致 |
| 15 | 弧带手势**判定语义**（左移取消 / 右移或中性松手接受 / 纵向不参与） | `:835-839` 三态；`:4120` 中性=接受；`:843` 上滑无语义 | `services/voice-gesture.ts:48-52` `decideVoiceSwipe`；两页共用 | ✅ 语义一致（阈值 32/56 亦为原型 `:2202` 真机建议值，非自创） |
| 16 | 手势阈值**唯一实现**（禁两页各写一套） | `:845` 原型不实现不对称 | `voice-gesture.ts:36-41` 单点常量；`index.ts:34`/`chat/index.ts:35` 同源 import | ✅ 优于原型（消除两页口径漂移） |
| 17 | 录音态取消入口（显式文字，非裸箭头） | `:843`「✕ 取消 保留在顶部做兜底」 | `index.wxml:143` `× 取消`（U+00D7，注 `:386` 说明缺字形风险） | ✅ 语义归位 |
| 18 | 发现页未登录能力清单 | `p-discover:1312+` 4 张卡（语言翻译官/合同评估/新概念英语/记账） | `discover/index.wxml:12` desc 逐字点名 4 卡 | ✅ 一致（S5：说明 + 唯一出路=登录） |
| 19 | list 的 source 中文化 | — | `list.wxml:28-29` `item.sourceText` | ✅ 通过（H5 术语一致，不再渲染英文原值） |

**D3 主体结论**：手输页结构与原型 **1:1**（五行表单 + 卡外主按钮 + wrap chips + 时间快选），分类标签/错误文案/placeholder/备注上限/直接提交语义全部逐字一致。偏离集中在「色档 / 圆角档 / 压缩刻度 / 页头形态」四类，其中 3 类有登记或为 2026-12-11 用户拍板，1 类（备注文字色）未登记，见建议-1。

---

## 未覆盖项（含原因）

| # | 未覆盖项 | 为什么没有证据 |
|---|---|---|
| **U1** | **手输页「表单式」实现侧渲染截图 —— 不存在** | 🔴 交付单指定的证据面 `2026-12-11-D1-D4修复-rd-engineer/04-证据-渲染对比/缺陷3-手输-修复前.png`、`…修复后.png` 经目视**均为重做前的大数字式**（¥ 巨字居中、备注右对齐、分类仅 1 颗可见、且含 `046cbdb7` 已按 A-1 删掉的页内 `‹`）。时间戳 20:19 < 提交时间 23:03 ⇒ 该两图不能作为本次实现证据。全产物树检索 `*手输*/*manual*/*表单*` 仅命中原型侧图与上述 2 张旧图，无表单式真机/模拟器截图。故 D3-b 视觉并置层对本页**无法执行**，本报告的手输页一致性结论为**代码级**（wxml/wxss 逐规则比对）而非像素级 |
| **U2** | 语音弧带「左右横移判定」的实现侧视觉态（左半弧变红放大 / 右半弧变橙 / 中央换「松手取消 / 松手就记」） | 无任何实现侧截图。仅能证「判定函数与状态机正确」（`voice-gesture.ts` + `tests/voice-gesture.test.ts` 34 tests 全绿），**不能证**视觉换色/放大在真机生效。真机是否换色属未验证 |
| **U3** | ASR 三值失败态（`AsrFailure` 扩 3 值 + `silentAuth`）的界面呈现 | 无实现侧截图；`缺陷1-没听清-修复前后.png` 属 D1-D4 阶段的另一缺陷（文案截断），不覆盖 AsrFailure 三值分支 |
| **U4** | D3-b 视觉并置层：`docs/ui/baselines/{app}-{page}-{impl}.png` 未落盘 | 按 `specs/design-reviewer/design.md` §3.6 D3-b，实现截图应存 baselines 目录并与原型并置出差异表。本批缺 impl 侧基线与 22 屏原型并置 |
| **U5** | **A1/A3 锚点集合比对对本批为空集** | 原型 `#p-lg`/`#screen-manual` 全段 `data-dr="` 命中 **0**（全文件仅 10 处，全在 `p-chat/p-discover/p-mine/p-agreement/p-bind-email` 与 modal）；实现侧 `data-dr` 亦 **0**。两侧皆空 ⇒ D3-a 的锚点层无法对本批给出通过/不通过判据。另 `01-日常使用.md:47` 记「S6 D3 一致性评审 → B3 R11b（当前 off）」、`:83`「R11b off，完全不跑」 |
| **U6** | 原型基准 sha 不可解析 | 见文首 sha 口径订正：`dc9973af` 非本仓 git 对象；可解析值为 blob `a022a65d` / 文件 sha1 `87ddfd57`。R11 的 `Proto: <sha>` 若照抄交付单值，机器解析会失败 |
| **U7** | 品牌端**字号阶梯未 token 化** ⇒ E4「字号取字阶」无法机判 | `app.wxss` 全文无字号 token（仅 `:74` page `21rpx` 与 `:77` line-height）；字号散写在各页。故本报告的 E4 判定只能退回「同页/同类页横向一致」，不能判「是否阶内」 |
| **U8** | checklist **J 段**（原型演示控件：场景包 ≥3 / 屏清单 / 假开关 / 可隐没） | J 段判的是「可点击交互 HTML 原型稿」本身；本单被审物是小程序实现，J 段不适用（非缺证，属不适用） |
| **U9** | 用户真机验收结论 | 已真机验收通过（表单式）仅作「交互闭环已由人确认」的旁证，**未计入**本报告任何「通过项」，也未据此提升结论 |

---

## 重要 / 建议

> 严重级说明：本报告 **阻塞 0**。以下 8 项均**不阻塞**，但第 1、2、5、8 项需排期修或被明确接受；
> 若用户认为第 1 项不可接受，可将其升格为阻塞并走 token 修正（升格权在用户，不在评审方）。

### 重要（8 项）

**重要-1 ｜[G3] 手输页 + 记账首页 7 类文字对比度未达 AA（本报告最高优先级）** — 阻塞：否
- 反例（实测值，可用 `node` 复算）：表单 5 个标签 `.f-lbl` 用 `--t3`（`manual.wxss:25`）= **1.88:1**（12px 非大字，AA 需 4.5:1）；未选 chip `--t2` on `--page-bg`= **≈3.4:1**；金额错误红字 `--red` = **3.91:1**；`.chip.on` `--brand-txt` on `--brand-soft` = **3.24:1**；`.seg-i.on` `--brand-txt` on 白 = **3.56:1**；`.total`/`.time`（`list.wxss:7/:18`）`--t3` = 1.88:1；`.vm-side` 中性态 `--t3` = 1.88:1。
- 判据：`design-system.md` **G3**（正文 ≥4.5:1；大字 ≥3:1）。
- 根因在 **token 层而非本批代码**：`app.wxss:37-38` 的 `--t2`(α.62)/`--t3`(α.34) 合成本身就过不了 4.5；原型 `:956` 的 label 同样用 `--t3` ⇒ 缺陷同源、被 1:1 继承。`app.wxss:19` 注释自述「`#EA580C` 白底 **4.9:1** 仍过 AA」实测为 **3.56:1**（口径错误，需订正；作大字/按钮底用时 3.56 ≥3.0 才勉强合规，见 `manual.wxss:78`）。
- 修法（择一，均需回流 design-system §8「同一问题第 2 次出现 → 升格条目」）：①`--t3` 压深到 ≥4.5:1 档（约 `#6E6E73` 级）；②12px 标签统一改 `--t2` **并**提到 14px/500 进「大字」档拿 3:1；③标签改 `--t1` 走 E10「正文与强调分离」的正文档。

**重要-2 ｜[G1 / X4] 本批新增裸 hex 10 处，绕过 token 层** — 阻塞：否
- 清单（`git show 046cbdb7 --unified=0` 新增行扫描；行号已逐条实读核对）：`index.wxss:187` `#2B0406`、`:188` `#4A2003`、`:200` `#FF9A9E`、`:201` `#FFC08A`、`:247` `#0E1526`、`:353` `#DDE3EE`、`:129`/`:218`/`:256` `#fff`；`chat/index.wxss:500` `#C0322F`、`:501` `#C2570B`；`index.json`/`manual.json` `#FFFFFF`（配置层，通常豁免）。
- 判据：`design-system.md` **G1**（色值只引 token，禁裸 hex/rgba；原型 `:root` 与端 token 定义层除外）+ 反模式 **X4**；`specs/design-reviewer/design.md` §3.6 D3-a 机检项。
- 评：这些裸值的**对比度是对的**（`#2B0406` on 白 18.7:1、`#C0322F` 5.62:1、`#C2570B` 4.50:1，均达标），问题是「本仓缺 `--red-txt` / `--brand-txt-deep` / 面板深色档 token」导致用裸值补。属机制缺口，会继续扩散。
- 修法：在 `app.wxss` 补 4 个语义 token（`--red-txt` / `--brand-txt-deep` / `--panel-dark` / `--line-strong`），本批 10 处改引 token。

**重要-3 ｜[E3] 新增行字重越界 700 × 3（D3-a 机检红灯）** — 阻塞：否
- 证据：`manual.wxss:16` `.title{font-weight:700}`；`index.wxss:187/188` `.arc-lbl{font-weight:700}`。
- 判据：**E3**（字重只用 400/500/600）；`specs/design-reviewer/design.md` §3.6 D3-a「字重越界（非 400/500/600）扫 diff」。
- 评：700 是**品牌端存量约定**（`index.wxss:11`、`list.wxss:6/:19`、`statistics.wxss:6/:18` 皆为 700），本批是「沿用存量」而非新造。但仍与本批新增文件同时命中机检项 ⇒ 需么改 600、要么把「品牌端 700 例外」写进 `design-system.md` E3 的例外登记（E12 同构做法）。

**重要-4 ｜[P2 / E4] 账本四页页内大标题不统一，且注释断言失实** — 阻塞：否
- 证据：`manual.wxss:16` **44rpx/700**、`index.wxss:11` **44rpx/700**、`list.wxss:6` **40rpx/700**、`statistics.wxss:6` **40rpx/700**。
- 反例：`manual.wxss:14` 注释写「与 index.wxss / list / statistics **三页逐字同款**」——实测三页里 2 页是 40rpx，**注释为假**。后续维护者按注释对齐会再制造一次漂移。
- 判据：**P2**（同端同类元素形态一致）+ **E4**（字号取字阶，禁阶外值；品牌端取端内字阶）。四页两种标题字号 = 并置即现差异（P5/E7 同一判据族）。

**重要-5 ｜[A3 / D3] 追溯链断裂：实现注释引用「原型 :NNN」65 处，抽查 7/7 错位** — 阻塞：否
- 证据（抽样，`sed -n '<n>p' prototype/index.html` 实读）：注释引「原型 `:453` add-btn」实际是 `.ph-bind` CSS；「`:459` hero」实际是 `.ei::placeholder`；「`:470` 条目流」实际是 `.phone.welcome-mode .tabbar`；「`:520` 空态」实际是 `.agent-badge .ab-dot`；「`:572` rec-dim」实际是 `.nce-leadbox`；「`P:777-856` 弧带」实际是弧带注释文字段（CSS 在 `:828+`）；「`P:282-290` 麦克风圆钮」实际是 `.msg.me`。另有 `voice-gesture.ts:17` 引「`P:592-599` + `P:1539-1598`」，实际手势内容在 `:835-845` / `:2202` / `:4118-4193`。
- 计数：`packageLedger/ pages/ services/` 内引用原型行号的行共 **65** 处。
- 判据：**A3**（原型与实现须同名同语义，改名/删除须同步改两侧并在评审报告登记）；`design.md` §3.6 D3-a 锚点/引用可比性。
- 影响：原型因新增屏导致行号整体漂移（如 add-btn 已从 `:453` 移到 `:745/:2021`）。下轮任何人按注释跳转都会看到无关内容 ⇒ D3 复比不可执行。
- 修法：65 处不逐条改，改锚定式引用（引 `#screen-manual` / `.f-row` / `arc-svg` 这类选择器，不引行号），或一次性批量重算行号并在报告登记换算表。

**重要-6 ｜[G8 / E11 / D3] 记账首页 hero 与原型 4 处偏离（未登记）** — 阻塞：否
- 逐项：①原型 `:670` `.hero` 有 `border:1px solid var(--line)`，实现 `index.wxss:19-23` **无 border**（G8「分隔优先 hairline」）；②原型 padding 20px，实现 `32rpx 32rpx 28rpx`（上下不等，F3「卡片内边距四周相等」）；③原型 `:671` `.lbl` 用 `--t2`，实现 `index.wxss:25` 用 `--t3`（更淡，叠加重要-1 的 1.88:1）；④原型 `:678` `.amt` 30px/500/`letter-spacing:-.5px`，实现 `index.wxss:27` 68rpx(=34px)/600/无负字距（E11「标题 ≥h3 用负字距」）。
- 判据：G8 / F3 / E11 + D3 一致性。
- 评：放大主数据到 34px 有「E2 单焦点」的正当性，但 4 项一起改且无登记 ⇒ 下轮原型比对必再判偏离。

**重要-7 ｜[P6 / I 段] 新增未在原型登记 UI 元素 3 处** — 阻塞：否
- ①手输 `.tip` 失败提示放在主按钮**下方**（`manual.wxml:101-103`）：原型 demo 恒成功、**无失败态**，位置由实现自定；②chat 语音浮层新增 `.vm-sides`（`chat/index.wxml:268-271`「‹ 取消 / 接受 ›」）：原型 chat 浮层 `:328-336` 只有 `.vm-wave + .vm-tip + .vm-sec`，**无左右提示**；③金额 `placeholder="0.00"` + 空初值（`manual.wxml:38`）：原型 `:2452` 预填 `35`。
- 判据：**P6**（未定义不脑补，需求未定义的交互路径显式标注待确认）+ checklist **I 段**。
- 评：三处**方向都对**（尤其 chat 无弧带、不加提示则手势不可发现；空初值比预填 35 正确）。缺的是「写进原型/设计决策记录」，现在只写在 wxml 注释里 ⇒ 原型侧下次仍是无此元素。

**重要-8 ｜[A3 / X9 相邻] 原型侧未同步 A-1 删除；锚点层对本批不可用** — 阻塞：否
- 证据：实现已按 2026-12-11 拍板删除页内 `‹`（`manual.wxml:19-25` 说明 + `manual.ts:149`「handler 已删」），但原型 `:2447` 仍渲染 `<div class="back" onclick="go('ledger')">‹</div>` ⇒ **只有实现侧改了，原型侧没改**。
- 判据：**A3**「改名/删除须**同步改两侧**并在评审报告登记」；**X9**（实现删掉/改名原型锚点元素且未登记 = D3 阻塞项）。
- 定级说明（不升阻塞的推导）：X9 的对象是「原型锚点元素」，而 `#screen-manual` 段 `data-dr` 命中 **0**（见 U5）⇒ 该 `‹` 不构成 A1 意义上的锚点，X9 不成立；且删除已获用户拍板、`navigationBarTitleText:""` 保证原生返回在。故定「重要」：**本报告即为其 A3 要求的事后登记**，但原型侧仍需同删，否则下轮复比必再判漂移。

### 建议（无硬判据支撑，可驳回）

1. **[E 段]** 备注输入文字色 `--t2`→`--t1`（原型 `:2461` `color:var(--t2)`；实现 `manual.wxss:37` `--t1`）——未登记偏离；`--t1` 更清晰，但与原型色档不一致。
2. **[E4]** chip / seg 正文字号 13px→12px（原型 `:913` 13px、`:908` 13px；实现 `manual.wxss:65/55` 24rpx=12px）。若采纳重要-1 的修法②（14px/500 进大字档），顺带解决本项。
3. **[H 段]** `manual.wxss:50` 注释「金额错误文案…**原居中**，改左对齐」与原型不符：原型 `:963` `#p-lg .form-row .msg` 无 `text-align`，本就是左对齐。注释失真会让后续维护误判。
4. **[F 段]** chat `.vm-sides` 字号 22rpx(11px)（`chat/index.wxss:495`）低于同页 `.vm-tip` 26rpx(13px)：**手势可发现性**是 B1 的核心，却用全页最小字号；建议 ≥24rpx 或在录音中把 `‹ 取消 / 接受 ›` 提到与 tip 同级。
5. **[交付口径]** 交付单原型 sha `dc9973af` 不可解析（见 U6）：R11 `Proto:` 若照抄会在 `^Proto:\s*[0-9a-fA-F]{7,40}` 之后指向不存在的对象。建议改 `a022a65d`（blob）或在原型单独 commit 后取 commit sha。

---

## 结论

⚠️ 有条件通过

- `阻塞: 0` / `重要: 8`。**0 阻塞 ⇒ 按 `gates.yaml` 的 `report_header_blocking_zero` 检查，本报告可作 `Design: pass` 的落盘依据**；机器门放行，不放行的是「D3 已完整做完」这句话。
- **D2（设计/原型合格性）：通过（带 1 项前提）**。手输页版式、任务闭环、状态矩阵、文案全部合格；唯一实质性设计缺陷是**对比度**（重要-1），且缺陷在原型基准本身 + 品牌端 token 层，不是本批代码引入。此前提出由原型侧订正（回流 `ux-prototype-designer`），本批不因此退回。
- **D3（实现一致性）：通过（代码级）**。结构与原型 1:1（覆盖项 19 行映射），语义级一致（手势判定、提交契约、文案逐字）；偏离 4 类，3 类有登记/拍板，1 类（备注色）见建议-1。**像素级不通过验证**：U1 说明本批**没有**表单式的实现侧截图，D3-b 视觉并置层（U4）未做 ⇒ 「D3 已过」应写作「D3 代码级已过，视觉并置层待补」。
- **可写 `Design: pass` 的判据**：`阻塞: 0` + 报告落盘进 git（本文件）+ `Design` trailer 指向本文件。**不建议**在同一 commit message 里写「D3 视觉已并置核对」这类超出证据的话。
- 若重要-1 被用户升格为阻塞：此时**不能写 `Design: pass`**，须先改 `app.wxss` 的 `--t3`/`--t2` 档位（或 12px 标签升 14px/500），改完重跑本报告的对比度复算（`node` 脚本口径已给）与 `ledger-manual-form.test.ts`。

### 质疑回流

- → **ux-prototype-designer**：订正原型 `#screen-manual` 的三处（① `:956` label 色档低于 AA；② `:913` chip 13px / `:908` seg 13px 与实现 12px 不一致，二选一后两侧同步；③ `:2447` 页内 `‹` 按 A-1 拍板删除）＋ 把「失败态提示位」「chat 左右手势提示」两个新增元素补进原型（重要-7）。
- → **rd-engineer（下一批）**：重要-2（10 处裸值补 token）、重要-3（700 → 600 或登记例外）、重要-5（65 处引用改锚定式）、重要-6（hero 4 项偏离登记或对齐）、U1（补表单式实现侧截图进 `docs/ui/baselines/`）。
- → **用户（商业判断，非评审方代办）**：重要-1 是否升格为阻塞 / 是否接受当前对比度现状。

### 验证命令（可复算）

```
cd /Users/geekwen/workspace/web_system/apps/kedou-ai-minigram
npx jest --config tests/jest.config.js tests/ledger-manual-form.test.ts tests/voice-gesture.test.ts tests/ledger-amount-hitarea.test.ts
# → 3 suites / 34 tests 全 PASS

cd /Users/geekwen/workspace/web_system
git show 046cbdb7 --unified=0 -- apps/kedou-ai-minigram | grep -E '^\+' | grep -E 'font-weight|#[0-9a-fA-F]{3,8}'
# → 字重越界 3 行、裸 hex 10 处（重要-2 / 重要-3 清单来源）

git cat-file -t dc9973af   # → fatal: Not a valid object name（U6）
git rev-parse 046cbdb7:apps/kedou-ai-minigram/prototype/index.html  # → a022a65d…
```
