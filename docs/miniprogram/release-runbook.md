# 小程序出码与版本管理手册（Preview / Upload / 体验版 / 正式版 Runbook）

> 适用范围：`apps/kedou-ai-minigram`（科豆 AI 小程序）与 `apps/dachengzi-minigram`（大橙子个人助理小程序），微信原生 + TS。
> 两包共用同一套后端域名（dev `https://dev.kedouai.com` / prod `https://kedouai.com`）与同一份出码手册；
> **包名、私钥路径、默认页等按各自包替换**，不要把本文件里的示例路径直接套用。
> 版本与环境切换的真源以各包 `app.ts` 的 `resolveApiBase()` 为准。
>
> ⚠️ **本仓库是公开仓库**：本手册及 `scripts/` 下脚本内**不得出现**服务器 IP、SSH 用户名、绝对路径、密钥路径。
> 需要这些信息的，去配置中心 / 本地环境配置取，不要写进仓库。

## 零、三十秒速查

| 我要干什么 | 命令 |
|---|---|
| 出码 + 推企业微信（默认 cli 免白名单） | `npm run publish -- preview` |
| **科豆**出预览码 / 上传（`apps/kedou-ai-minigram`，**无 `publish` script**） | `MINIPROGRAM_CI_PATH=<ci-dir>/node_modules npm run preview` / `npm run upload`（需 IP 白名单，见 §三） |
| 🔴 **大橙子发版（唯一发布入口，六件事一条命令 + 一行机读 JSON）** | `./scripts/release-one-shot.sh --mode preview --version <x.y.z> --require-dir '<正则>'`（详见 §零之二） |
| 出预览码（开发版，扫码即用，cli） | `npm run publish -- preview --no-push` |
| 🔴 **验当前改动 / 本机多 worktree 共用 appid** | **第 0 步基线对齐 + cli 出码链**（~~原写「+ cli 三步」：`cli open` → `cli cache --clean compile` → `npm run publish -- preview` 或 `cli preview`~~ → **2026-12-11 订正**：`cli open` → `npm run publish -- preview`（或 `cli preview --qr-format image --qr-output <项目内绝对路径>`）是**必要两步**；`cache --clean compile` 只是**可选清理**、其 `exit 0` 不证明任何编译），详见下方「cli 出码链与封装边界」 |
| 上传开发版本（cli，脚本到此为止） | `npm run publish -- upload`（上传前必做版本复核、上传后必留 receipt，见 §8.1） |
| 打印「设为体验版」人工分步指引（零副作用） | `npm run publish -- trial` |
| 打印「提交审核 → 发布正式版」人工分步指引（零副作用） | `npm run publish -- release` |
| 出预览码（ci，需白名单） | `MINIPROGRAM_CI_PATH=<ci-dir>/node_modules npm run publish -- preview --mode ci` |
| 上传开发版本（ci，脚本到此为止） | `MINIPROGRAM_CI_PATH=<ci-dir>/node_modules npm run publish -- upload --mode ci` |

## 零之一、cli ~~三步~~ 出码链与封装边界（2026-11-20 回流，验当前改动必读 · 2026-12-11 订正「三步」口径）

`npm run publish -- preview` 的 cli 模式**只调 ~~第三步~~ `cli preview` 这一步**（`scripts/publish.js` 的 `cliPreviewArgs()` 返回 `['preview', '--project', …, '--qr-format', 'image', '--qr-output', …]`）。它**不代做** `cli open`（显式切项目目录）；`cli cache --clean compile`（**清编译缓存、非编译步**，机制见本节末）是**可选清理**，脚本同样不代做。

🔴 **漏 `cli open` 的后果**：~~开发者工具 `reduxPersist:projectList` 里注册的是**上一次打开的项目目录**~~（**该句 2026-12-11 经一手实测证伪：术语三键错位，见下表；结论不变，`cli open` 仍必做**）；本机多 worktree 共用同一 appid 时，旧 worktree 会覆盖主目录，**只传 `--project` 出的码扫出来是改动前的代码**（2026-11-18 / 11-19 实测两轮返工）。

**三个键各是什么（2026-12-11 一手实测，别再把它们并成一个「上次打开」）**

| 键 | 形态 | 语义 |
|---|---|---|
| `last_select` | 单值，`localstorage_<md5>.json` 里 **61 B** 的一条 | **上次选择 / 打开的项目**（死路径 `/tmp/devtools-priority/…` 就存在这里） |
| `last_all_projects` | **35 项 list** | **最近打开过的项目们**（「idx=15 / idx=34 同 appid 并存」说的是它） |
| `projectList` | **2 项 dict**，键 = 绝对路径，值含 `appId` | **已知项目表**（机器认得哪些目录），**不是**「上次打开」 |

> 实测凭据（可复读，路径含空格记得引号）：`~/Library/Application Support/微信开发者工具/d1e8765721a6c23d43b14c95b1843e6b/WeappLocalData/localstorage_914f1d8fd4ec79bf7a0946881c319ec2.json` —— **870 B / mtime `2026-12-11 12:42:17`**，顶层键只有两个：
> `~/workspace/maozaidengwo` → `appId wx619bad8ee8d2c170`（`compileType:"game"`、`isGame:true`）；
> `~/workspace/web_system/apps/kedou-ai-minigram` → `appId wxe7635bce95e7cff0`（`compileType:"weapp"`、`isGame:false`）。
> （本仓公开，按手册头部约定只写 `~/` 相对形式；两个 appId 本就写在各自 `project.config.json` 里。）
> ⇒ 该文件里**一个 `/tmp` 都没有、项数就是 2** ⇒ 「`projectList` 里有 idx=34 / idx=15」在物理上不可能，那是 `last_all_projects`。
> ⚠️ **结论不变，错的只是理由句与术语**：`preview` 编译的是 **IDE 当前打开的项目**，不是命令行传的 `--project`。`--project` 只告诉 cli「对哪个目录下命令」，切不动 IDE 的编译目标。

🔴 **第 0 步 · 基线对齐**（每轮出码 / 上传前跑一次；幂等、内容零变化，**不是 cli 步骤**）

`scripts/publish.js` 的 `gitShortSha()` 取**本地 `HEAD` 的字面值**，写进 `cli-preview-qr.meta.json` 的 `gitSha` 与 `cli upload -d` 的描述。`HEAD` 只要落后于 master（分支自己的提交、或 master 上是 merge commit），即使与远端**逐字节一致**、`git diff origin/master` 为空，账面上的 sha 依然对不上，事后对账会被判成「码是旧版本出的」。2026-11-26 曾发生一次：出码早于 `--ff-only` 对齐 88 秒 —— 码对、凭证错。

```bash
git -C <出码目录> fetch origin master
git -C <出码目录> merge --ff-only origin/master        # 报 diverged / 冲突 → 停手问人，不强行合
git -C <出码目录> rev-parse --short HEAD               # 期望 == 下一行
git -C <出码目录> rev-parse --short origin/master
git -C <出码目录> status --porcelain                   # 期望：空
```

**判据（硬）**：`rev-parse HEAD` **严格等于** `rev-parse origin/master`。❌ 不接受「`git diff` 为空」「内容等价」「`HEAD` 是 merge 的父提交」作为通过理由 —— 那三样只证明码对，不解决账对。

**对账锚点只认 `origin/master` 的实时 ref**（先 `fetch` 再比）。本仓 `enable-auto-merge` 会在 CI 全绿后自动合并 PR（除 `draft` / `no-automerge` 标签 / `feature/manual-review/` 前缀三种逃生口外；2026-11-26 实测全绿后 64 秒自合），所以「发布前 PR 保持未合、等人审批合并」在本仓**不成立**，不得当作基线假设。

~~三步顺序不可省~~（**原句已作废**，2026-12-11 实测证伪，见下方「实测依据」）→ 正确口径：`open` → `preview` 是**必要两步**；`cache --clean` 是**可选清理**，其 `exit 0` 不证明任何编译。

> ⚠️ **「非必要」≠「应删」**：脏缓存场景（改了 `project.config.json` / 编译产物错乱）它仍有意义 ——
> 被否掉的只是「**顺序不可省**」这个断言，不是这条命令本身。

（`<主目录>` = 含本次改动的工程目录，用相对写法，不写绝对路径）

```bash
# 🔴 必须与下面的 `npm run publish` 在**同一条 shell 命令**里 export：env 缺失时
#    resolveCliBinary() 回落字面量 'cli' → 报 `spawn cli ENOENT`。这**不是**「开发者工具未登录」，
#    别按登录态排查。判据：exit 1 + spawn 类报错 = 环境变量问题，不是包的问题
#    （脚本 catch 不打印 e.stderr，看起来像出码失败）。
export WECHAT_DEVTOOLS_CLI=<开发者工具 cli 绝对路径>
CLI="$WECHAT_DEVTOOLS_CLI"
$CLI islogin                                            # 期望 {"login":true}
$CLI open --project <主目录>                            # ① 必要：显式切编译目标，不可省
# ② 可选清理（非编译步；原第②行「强制 TS 重编译、清缓存」这句标注已作废，见下「机制」）：
#    $CLI cache --clean compile --project <主目录>       # 清编译缓存；exit 0 不证明任何编译
npm run publish -- preview --no-push                    # 出码（等价 cli preview，脚本已带 --qr-format image --qr-output）
```

**② 实测依据（三条同时成立，2026-12-11）**

- 13:07 那轮 IDE 日志：`OPEN 13:07:28.638` → `PREVIEW 13:07:30.198`，**只隔 1.56 s**；
- **`13:0x` 之后全日志 `CLEAN_CACHE` 计数 = 0**（即那轮根本没跑这一步）；
- 仍然 `[uploadFile] compile 391ms` → `packCodes 5ms` → `progressSuccess 13:07:39.098` **成功**，并落盘 png **47,206 B**。

**② 机制：`cli cache --clean compile` 不编译**

`compile` **不是**「被吞掉的位置参数」，而是 `--clean` 这个**必填选项的合法取值**（`storage|file|compile|auth|network|session|all`），**整条命令 = 清编译缓存**。负向探针 `cli cache --clean __bogus__` 会报 `Invalid values … Choices: "storage","file","compile",…` 且 `exit 1`，坐实它是取值而非子命令。

> ⚠️ 而且 `✔ cleancache` **连「缓存真被清」都不证明**：IDispatch 前有 `if (e.projectId === r.projectpath)` 过滤，**窗口不匹配时循环空转、照样 `exit 0`**（静默空转）。
> ⇒ 文档一律写「清编译缓存（**非编译步**）」。**不要去找一个不存在的 `cli compile` 子命令** —— `cli --help` 共 19 个子命令，里面没有它；唯一像编译的 `cli engine build` 结束会 `quitIDE()`，**不能用于出码链**。

🔴 **`--qr-format` / `--qr-output` 必须写死（这条决定「码能不能被外部验证」）**

- `cli preview` **默认 `--qr-format terminal`** —— 只把二维码打到终端、**不落文件** ⇒「码能不能扫」永久悬空，且**零落盘不代表没出码**。
- 要拿到可被外部验证的凭据，必须显式加 **`--qr-format image --qr-output <项目内绝对路径>`**。
- 🔴 **`--qr-output` 必须是项目内的绝对路径**；写 `/tmp/xxx.png` 会报「二维码输出路径无效或不存在（**code 17**）」，**100% 失败**。出处原文（`apps/dachengzi-minigram/scripts/publish.js:378-381` 注释）：「为了不污染仓库把二维码写到 `/tmp` 看起来最讲卫生、实际 100% 失败」；同文件 `:569` 的失败提示也写着「勿改 /tmp」。
- `publish.js` 早已内建这两个参数（`cliPreviewArgs()` = `['preview','--project',…,'--qr-format','image','--qr-output',…]`，`:382-383`）⇒ 走 `npm run publish -- preview` **不必手加**；**手敲 `cli preview` 时必加**。

**默认可复制形态（直接 `cli preview`，不经 `publish.js`）**

```bash
CLI=/Applications/wechatwebdevtools.app/Contents/MacOS/cli   # 或在 PATH 里直接写 cli
PROJ=<项目绝对路径，如 apps/kedou-ai-minigram>                # 本仓公开，按手册头部约定不写死本机绝对路径
TS=$(date +%Y%m%d-%H%M%S)
OUT="$PROJ/.ci-output/cli-preview-qr-$TS.png"                 # 必须在项目内，勿写 /tmp
"$CLI" islogin
"$CLI" open --project "$PROJ"                                  # 不可省：切换编译目标的唯一命令
"$CLI" preview --project "$PROJ" --qr-format image --qr-output "$OUT"
```

> `open` **不可省**（它是切换编译目标的唯一命令）；`--qr-output` 落在 `.ci-output/` 会被 `packOptions.ignore` 排除
> （两个包的 `project.config.json` 都有 `{"type":"folder","value":".ci-output"}`；`git log -S` 指向 commit `9adf0640`，
> `2026-12-10 18:00:41` 加的这条 ignore）⇒ **不污染包体**。
> ⚠️ 本仓是公开仓库（见手册头部），上面 `PROJ` / `CLI` 用占位符，**别把本机绝对路径写进本文件**。
> 🔴 **归档 / 分发这张码时必须连「失效时刻」一起发**：文件名 `cli-preview-qr-<YYYYMMDD-HHMMSS>.png` 的时间戳是
> **生成时刻、不是失效时刻**，文案须写「预览码有效期至 `<T>`（厂商口径 25 分钟，未实测）」—— 规则与理由见 §8.2。

**动手前 4 项核对**（缺一不执行）：① **先跑「第 0 步」**，该目录 `git rev-parse --short HEAD` == `git rev-parse --short origin/master`（**字面相等**）② `git status --porcelain` 为空 ③ 目标文件 sha256 与改动后一致 ④ ~~开发者工具 `reduxPersist:projectList` 中**已含 `<主目录>`**（不含、或其中最末一项不是本目录 ⇒ 本轮必须 `cli open`，它会把「上次打开的项目」换成本目录）~~ ← **2026-12-11 订正**（`projectList` 是**已知项目表**，2 项 dict、键=绝对路径、值含 `appId`，它只证明「机器认得这个目录」，**不证明「IDE 当前打开的是它」**；「上次打开」在 `last_select`，单值 61 B，见 §零之一 三键表）：④ 分两条判 —— **(a) `last_select` 是否为本目录**（否 ⇒ 本轮必须 `cli open`，它会把「上次选择/打开的项目」换成本目录）；**(b) `projectList` 是否已含本目录键**（否 ⇒ 首次 `open` 会写入）。原句后半「**判据看「本目录是否已注册」，不看「本机有几个 worktree」—— 数量随时在变，写死即过期**」**仍然成立**。仅做前 3 项 git 核对仍会踩同 appid 覆盖。

> 🔴 **命令真源唯一**：出码命令全文只在本手册 §零 / §8.1 与 `scripts/publish.js`；接单第一步（判链 / 前置 / 完成判据）见 `docs/development/发布与出码-接单路由卡.md`。用户级 `mp-preview` skill 的「SSH dev + `preview.mjs` 为主通道」是 **11-12 历史口径，非执行入口**；出码走本手册 cli 出码链（~~原文写「cli 三步」~~ → `open` → `preview` 必要两步，`cache --clean` 可选）、推送仍走该 skill 的 `wecom-push.mjs`。`miniprogram-ci` / 白名单通道只适用于 §1.3 所述固定出口 IP 执行机。

> 🔴 **能力边界（务必先读，见 §8.3 / §九）**：本手册所有脚本**只到「上传开发版本」为止**。
> 微信不向自建小程序开放「设为体验版 / 提交审核 / 发布」的服务端接口（开发者工具 CLI 共 19 个
> 子命令、无版本管理接口；`miniprogram-ci` 只到上传/预览；开放平台 `wxa/*` 属「第三方平台代商家
> 管理小程序」模式，需服务商资质 + 商家授权 + `authorizer_access_token`）。
> **官方流程为人工**：上传开发版本 → 公众平台 → 管理 → 版本管理 → 开发版本 →
> ① 设为体验版 **或** ② 提交审核 →（审核通过后）→ 点击发布（全量 / 分阶段）。
> `trial` / `release` 只打印指引，脚本不代做、也不会自称已推进到体验版 / 正式版。

cli 模式走微信开发者工具登录态，**不需要 IP 白名单**；只有 ci 模式才需要在固定出口 IP 的执行机上跑
（原因见 §1.3）。~~跑完二维码落在 `apps/<app>/.ci-output/`（该目录已 gitignore）。~~
→ **2026-12-11 订正**：这句只对**显式给了 `--qr-output`** 的调用成立（`publish.js` 已内建；`preview.js` ci 模式走 `qrcodeOutputDest`）。**裸 `cli preview` 默认 `--qr-format terminal`、不落任何文件**（见 §零之一 ③）。真落盘时在 `apps/<app>/.ci-output/`（该目录已 gitignore，且已在 `packOptions.ignore` 里，不进包体）。

---

## 零之二、唯一发布入口 `release-one-shot.sh`（大橙子，出码/上传都走它）

`apps/dachengzi-minigram/scripts/release-one-shot.sh` 是**唯一发布入口**：把「目录 / 版本 / sha /
CLI / 门禁 / 留证」六件事压成一条命令，一个前置步骤 + S0–S6 任一步失败立刻退出，最后打**一行机读 JSON 结论**。

```bash
cd <workspace>/web_system-<本轮发布树>
./apps/dachengzi-minigram/scripts/release-one-shot.sh \
  --mode preview --version 1.0.18 \
  --require-dir '^web_system-1018-r2$' \
  --expect-sha 47f74ba8
```

### 步骤与留证

| 步 | 做什么 | 说明 |
|---|---|---|
| 前置 | 补齐 / 校验 `WECHAT_DEVTOOLS_CLI`（未设则回落官方路径，且要求可执行） | **必须在 S1 之前**：P6 要求 CLI 可执行，而该变量默认就是「未设置」；顺序颠倒会把「缺环境变量」读成「出码失败」 |
| S0 | 切到脚本自身所在 app 目录（无视外部 cwd），打印 `PWD=` / 模式 / 期望 sha / `HEAD` | 防「在别的树里跑这条命令」 |
| S1 | `node scripts/preflight.js --root . --require-dir <正则> --expect-version <版本> [--expect-sha]` | 失败即退；**不透传 `--skip-preflight`**（脚本不提供跳过开关） |
| S2 | 目录硬检：worktree **顶层名**必须匹配 `--require-dir` 的正则（判顶层名，不是 `apps/<pkg>`） | 连 S1 已判过也再判一次：脚本被拷到旧树里跑时，那边的 `preflight.js` 可能还不认 `--require-dir` |
| S3 | 回报 CLI 就绪（只回报，不改状态） | — |
| S4 | `node scripts/publish.js <mode> --require-dir <正则> [--desc] [--expect-sha] [--no-push]` | 同一条目录正则还给 `preflightGate`，否则 S1 放行的目录会在 S4 被二次判红 |
| S5 | 真算二维码 `sha256` + 现算剩余有效期，打三行 `[QR] …` | 有效期**不当常量**：`.ci-output/cli-preview-qr.png` 这个固定路径 30 分钟被覆盖 3 次，任何写死分钟数/固定路径的凭证都会过期 |
| S6 | 一行机读 JSON：`EVIDENCE_LOCKED` `mode` `version` `gitSha` `qr{path,sha256,expireAt}` `preflight` `requiredDir` `forcedDir` `reason` | 失败时同样打（`EVIDENCE_LOCKED:false` + `reason`）后 exit 1；下游（人 / 文档 / 聊天记录）核同一份事实 |

### `--require-dir`：必填、**无默认**

脚本**不接受默认值**，因为它没有能力从 `--version` 推出任务号/轮次（`1.0.18 → 1018` 只是巧合，
工作区里还有 `web_system-9027` 这种不以版本号命名的树）。猜错比不猜更危险。

```bash
# ✅ 正例①：精确到轮次（推荐写法，轮次写死）
--require-dir '^web_system-1018-r2$'

# ✅ 正例②：放开同任务号（多个同任务号 worktree 都确实要发时才用）
--require-dir '^web_system-1018(-r2)?$'
#   ⚠️ 这条**也**匹配 web_system-1018（1.0.18 旧树 019d282b，包已提审）。
#      用之前先 `ls -d ~/workspace/web_system-1018*` 核对工作区里有没有旧树；
#      S1 也会打提示「本次 --require-dir 也匹配 web_system-1018（包已提审）」。

# ❌ 反例：只写任务号 = 精确命中已提审的旧树
--require-dir '^web_system-1018$'
#   web_system-1018 是 1.0.18 第一版（019d282b），包已提审；从旧树再出码 = 事故。
```

正则会先在本脚本里编译一次（非法正则立刻报「你的正则写错了」，而不是走到 preflight 抛 JS 堆栈）。

### `--force-dir`：会**同时**放开 preflight 的 P4

`--force-dir "<为什么只能在这里出码>"`（至少 4 个字）不是「只跳过脚本自己的 S2」：

- 跳过 **S2** 目录硬检；
- 并给 S1 / S4 的 preflight 传 `--allow-any-dir`，把 **P4 目录白名单降为告警**（否则 S1 的 P4 会先把它拦掉，「跳过」就是假的）；
- 理由原样写进 S6 的 `forcedDir` 字段，发布后若发现站错目录，据此追责。

**用了就欠一个理由**，且这条理由会留在机读结论里。正常出路是**换到本轮发布 worktree 再跑**，不是加 `--force-dir`。

### 其它参数

| 参数 | 说明 |
|---|---|
| `--mode preview\|upload` | 必填 |
| `--version <x.y.z>` | 必填；P1 会同时核 `package.json` 与 `utils/version.ts` 的 `APP_VERSION`，两者都必须等于它 |
| `--expect-sha <短sha>` | **强烈建议**；P3 与 S4 各核一次 |
| `--desc <文本>` | upload 的开发版本描述，原样透传 `publish.js` |
| `--no-push` | preview 时透传，只出码不推企微群 |
| `-h, --help` | 打印说明 |

> 🔴 边界同全手册：本脚本只到「出预览码 / 上传开发版本」为止。设为体验版、提交审核、发布正式版
> 微信不开放接口，必须人工在公众平台操作 —— 脚本不代做、也不自称已推进（见 §零之一 的能力边界）。

---

## 一、一次性前置条件

### 1.1 CI 私钥 `private.key`

🔴 **私钥不应放在小程序项目根。** 小程序项目根就是**打包根**（`miniprogramRoot` 缺省时，打包根 = app 目录
这一层），放进去的文件会被编译器当作**待打包资源**看待。它进不进包取决于 `packOptions.ignore`，
**不取决于它在不在 `.gitignore` 里** —— `.gitignore` 只管 git，**管不了打包**。这两件事必须分开管。

**根治方向（首选）**：私钥放**仓外 / 包外**目录（如 `~/env_config/`），用环境变量把路径传给脚本。
⚠️ 现状限制：`scripts/preview.js` / `scripts/upload.js` 里私钥路径是**硬编码包根**
（`path.join(ROOT,'private.key')`，无 env 覆盖），所以 ci 模式眼下只能放包根。
代码侧已留待办（`scripts/lib/miniprogram-preflight.js` 提示「让 preview.js/upload.js 支持
`MINIPROGRAM_PRIVATE_KEY_PATH`，把私钥移出包目录」）。**代码支持之前，必须走下面的双层防线。**

> ⚠️ **过渡态声明（必读 —— 别把下面这套当成合格态）**
>
> 1. **现状**：私钥仍在包根，靠 `packOptions.ignore` + `.gitignore` **双层排除**，再用三条自证命令兜住。
> 2. **这不是合格态，是过渡态**：只要任一 app 的 `project.config.json` 里那条
>    `{"type":"file","value":"private.key"}` 被删掉，私钥**立刻进包**（P2 会变红 —— 但那是在
>    你已经准备出码之后，且只在 ci 模式生效）。
> 3. **根治方向**：移出包外 + `MINIPROGRAM_PRIVATE_KEY_PATH` 环境变量 —— **当前代码不支持**
>    （`apps/kedou-ai-minigram/scripts/preview.js:89`、`apps/kedou-ai-minigram/scripts/upload.js:65`
>    与大橙子同款，均硬编码包根、**无 `process.env` 覆盖**）⇒ 台账 **#9100** 的根治要求
>    **尚未满足**，任何文档都不得写成「已满足」。

#### 若因工具链必须放在仓内（= 当前 ci 模式的现实）

公众平台 → 开发管理 → 开发设置 → 小程序代码上传密钥 → 下载，放到：

```
apps/kedou-ai-minigram/private.key
```

放进去**必须同时满足下列三条，缺任一条就是泄露**：

**① 打包闸门：`project.config.json` 的 `packOptions.ignore` 有显式 file 条目**

```json
{
  "packOptions": {
    "ignore": [
      { "type": "file", "value": "private.key" }
    ]
  }
}
```

（`{"type":"file","value":"private.key"}` 与 `{"type":"suffix","value":".key"}` 有其一即可；前者更窄、
更不容易被后人误删。出码门禁 **P2 只在「私钥确实位于包根」时**才核这条规则还在不在 —— ci 模式下缺规则即变红
（包根有 key 必然触发）。⚠️ **私钥一旦不在包根，P2 就不再核这条规则**：`rootHits` 为空时那段判断整块不执行、
**静默通过、连 warning 都不打**。那时对这条规则的唯一机器保障是静态测试
`apps/dachengzi-minigram/tests/pack-ignore-key.test.ts`（改掉规则即红）——**别把「P2 兜着」当永久承诺**。）

**② 版本闸门：`.gitignore` 命中**

```gitignore
# 显式路径（最窄，推荐）
apps/kedou-ai-minigram/private.key*
# 兜底（防新项目漏配）
*.key
*.pem
```

**③ 落盘后三条命令自证（每次换机器 / 换目录都跑一遍）**

```bash
chmod 600 apps/kedou-ai-minigram/private.key

# ① 从未入库：必须 RC=1（"did not match any file(s) known to git"）
git ls-files --error-unmatch apps/kedou-ai-minigram/private.key
# ② 从未进过历史：必须 0 条输出
git log --oneline --all -- apps/kedou-ai-minigram/private.key
# ③ 确实被 gitignore 命中：必须打印命中规则
git check-ignore -v apps/kedou-ai-minigram/private.key
```

**为什么三条一个都不能少**：

| 漏掉哪条 | 后果 |
|---|---|
| 漏 ① `packOptions.ignore` | 私钥**随包上传**，进包体与开发者工具缓存，可被下载解包 —— **当场泄露**；且微信不支持回退已发版本，收不回 |
| 漏 ② `.gitignore` | 一句 `git add .` 就入库；入库后**永久留在历史里**，删文件删不掉（要 rewrite history + 强推 + 通知所有克隆） |
| 漏 ③ 的「未跟踪」核验 | `.gitignore` 拦不住 `git add -f`；文件可能只在 index 里，`git status` 看着干净，一次提交就永久泄露 |
| 漏 ③ 的「历史」核验 | 「现在没提交」≠「从来没提交过」；只跑 `git status` 会漏掉**已经永久泄露**的事实 |

> 现场对照（2026-12-11 实测 `apps/kedou-ai-minigram/private.key`，1679 B / mtime 2026-10-10 17:03）：
> `packOptions.ignore` 含 `{"type":"file","value":"private.key"}`、`.gitignore:93` 的 `*.key` 命中、
> `ls-files --error-unmatch` RC=1、`log --all` 0 条 ⇒ **当前不泄露**。
> 但「文件躺在包根」这件事本身要靠上面三条**持续**兜住 —— 新项目照抄「放到包根」却不照抄这三条，
> 就是下一次泄露。

### 1.2 AppID

读 `project.config.json` 的 `appid`，脚本自动取，无需手工填。
历史包袱：`scripts/*.js` 里曾硬编码占位 `your-appid`，现已改为读配置文件，不要再改回去。

### 1.3 IP 白名单（只对 miniprogram-ci 模式生效）

公众平台 → 开发管理 → 开发设置 → IP 白名单。

**cli 模式（微信开发者工具 CLI，走登录态）不需要 IP 白名单** —— 本机/执行机公网 IP
变了也不影响出码。日常开发、本机出码、免白名单，一律用 cli 模式（`publish.js` 默认）。

**只有 miniprogram-ci 模式（`publish.js --mode ci`）才需要 IP 白名单**，且**用固定出口 IP
的执行机出码，不要用本机**：本机公网 IP 会变
（家宽/办公网都是动态的），每次变都要改白名单，不可维护。执行机出口 IP 固定，加一次即可。

> 🔴 ci 模式**不是**「绕过门的另一条路」：`node scripts/publish.js preview --mode ci` 与 cli 模式
> 走同一道 `preflightGate`（P1 版本真实性 / P2 私钥不入包 / P3 工作区身份 / P4 目录 / P5 工作区干净 /
> P6 CLI 可执行），只是 **P2、P6 换判据**（ci 模式 P2 要求私钥存在且被 `packOptions.ignore` 覆盖；
> P6 在 ci 模式直接 skip，因为不调开发者工具 CLI）。
> **两个包现在都能这么说：直连 `node scripts/preview.js` / `node scripts/upload.js` 与走各自的
> npm 入口，过的是同一道门** —— 门禁已下沉到这两个文件的第一条动作（大橙子台账 9122，
> 科豆台账 9136）。**判据只有一份**，在仓库根共享层 `scripts/lib/miniprogram-preflight.js`；
> app 侧只剩接线：大橙子 `scripts/preflight.js` 是薄壳（re-export + 注入本包根），
> 科豆没有 preflight.js、由 `preview.js` / `upload.js` 直接调共享层的 `runGateOrExit()`。
> 逃生口与各条判据说明以**共享层文件头**为准，本段不复述入口清单（清单会变，复述就会过期）。
> ⚠️ 判据同形 ≠ **入口命令同形**：大橙子是 `npm run publish -- preview|upload`（有 `publish.js`
> 编排层与 `trial` / `release` 子命令），科豆只有 `npm run preview` / `npm run upload`（**没有
> `publish` script，也没有 `publish.js`**）。命令按包取，别跨包照抄 —— 本手册第 3 行的
> 「两包共用一份手册」**不等于两包脚本同形**。

实测证据：同一台开发机在 2026-10-10 当天，17:32 时出口 IP 是 `14.17.22.245`，
21:53 再跑变成了 `14.153.59.150` —— **不到半天换了一次**，白名单当场失效。
（这条只影响 ci 模式；cli 模式没有这个坑。）

判定出口 IP 时**以微信侧报错为准**，不要信 `curl ifconfig.me`：

```
[Preview] 失败: invalid ip 14.17.22.245, not in whitelist
```

实测本机 `curl ifconfig.me` 看到的与微信识别的**不是同一个**（本机走了代理出口）。
报错里给的那个 IP 才是要加进白名单的。

> **本机已评估：决定不加白名单** —— 理由：出码机走代理，出口 IP 不固定（同日实测换过一次，见上），加了也会失效；长期口径是换**固定出口 IP 的执行机**（§五 排错表同条）。
> 为什么 `curl ifconfig.me` 永远对不上：`miniprogram-ci` **继承 `HTTPS_PROXY`**（日志首行 `[info] miniprogram-ci is using proxy: …`）⇒ 微信侧看到的是**代理出口 IP**，不是本机真实公网出口。

### 1.4 其他平台侧配置

| 项 | 位置 | 说明 |
|---|---|---|
| request 合法域名 | 开发设置 → 服务器域名 | 预览版跑 dev 数据，配 `https://dev.kedouai.com` |
| 体验成员 | 成员管理 → 体验成员 | 预览码只有开发者本人 + 体验成员能扫 |
| 服务端口 | 开发者工具 → 设置 → 安全设置 | **非必需**，见 §4 误区 |

---

## 二、依赖隔离（必读，否则必踩）

### 2.1 现象

在仓库里直接跑会报：

```
TypeError: _lruCache is not a constructor
```

### 2.2 根因

monorepo 用 pnpm 提升依赖，根上提升的 `@babel/helper-compilation-targets` 版本
与 `miniprogram-ci` 的编译链不兼容。**此问题在脚本改造前就存在**，不是某次改动引入的。

### 2.3 解法

在仓库**之外**的独立目录单独装一份 `miniprogram-ci`，用 `MINIPROGRAM_CI_PATH` 指过去：

```bash
mkdir -p <ci-dir> && cd <ci-dir> && npm init -y
npm install miniprogram-ci@2.1.31 --no-audit --no-fund
```

> `<ci-dir>` 建议放在**用户目录下固定位置**（例如 `~/mp-ci`），别放 `/tmp`
> —— 临时目录会被系统清理，下次出码又得重装一千多个包。

然后：

```bash
cd <repo>/apps/kedou-ai-minigram
MINIPROGRAM_CI_PATH=<ci-dir>/node_modules npm run preview   # 出预览码
MINIPROGRAM_CI_PATH=<ci-dir>/node_modules npm run upload    # 上传开发版本
```

> 科豆**没有** `publish` script / `publish.js`（那是大橙子 `apps/dachengzi-minigram` 才有的编排层），
> 照抄 `npm run publish -- preview` 会得到 `npm error Missing script: "publish"`。
> 科豆的入口就是 `preview` 与 `upload` 两个 npm script；它们各自 `node scripts/<x>.js`，
> 而门禁就是那个脚本的**第一条动作** —— 直连脚本与走 npm 入口过的是同一道门。

两个脚本都支持这个环境变量；不传则回退到 `require('miniprogram-ci')`（在隔离环境未备好时会报错）。

> 后续若抽到发布流水线执行，**必须在动作脚本里显式注入 `MINIPROGRAM_CI_PATH`**，
> 否则流水线机器上会重现同一个 `_lruCache` 错误。

---

## 三、日常出码（科豆 `apps/kedou-ai-minigram`）

> 🔴 **本节命令一律以科豆为口径。** 大橙子走 §零之二 `release-one-shot.sh`（唯一发布入口）
> 或 §八 `publish.js` —— 两个包**判据同形、入口命令不同形**：科豆 `scripts/` 下只有
> `preview.js` / `upload.js` / `svg2png.js`，没有 `publish.js`，`package.json` 也没有 `publish` script。
>
> 科豆的出码载体就是写 `miniprogram-ci` 的那两个脚本，**没有 cli 模式的载体**，
> 所以本节 §3.1 / §3.2 都需要执行机出口 IP 在公众平台白名单内（§1.3）；「免白名单的 cli 模式」
> 在本包不成立。
>
> 两个入口都**先过出码门禁**（P1 版本真实性 / P2 私钥不入包 / P3 工作区身份 / P4 目录白名单 /
> P5 工作区干净 / P6 CLI 可执行 —— ci 模式 P6 skip），判据只有一份，在仓库根
> `scripts/lib/miniprogram-preflight.js`。**直连 `node scripts/preview.js` 与走 `npm run preview`
> 过的是同一道门**：门禁是脚本的第一条动作，绕不过也不需要绕。

### 3.1 出预览码（开发版，ci 模式 / miniprogram-ci）

```bash
# ① 执行机上先对齐代码（防止基于旧源码构建）——统一走 §零之一「第 0 步 · 基线对齐」，不要用 git pull
cd <repo> && git fetch origin master && git merge --ff-only origin/master

# ② 出码（npm run preview 就是 node scripts/preview.js；门禁是它的第一条动作，见 §1.3）
cd apps/kedou-ai-minigram
MINIPROGRAM_CI_PATH=<ci-dir>/node_modules npm run preview
```

产物：`.ci-output/preview-qr.png` + **`.ci-output/preview-qr.html`**。

**扫码请用 HTML 那个**。原因：二维码图片直接丢进聊天工具/IM 会被转码压缩，
压缩后手机常常扫不出来（踩过）。HTML 里用 data URI 内嵌原图，打开就是清晰的码，
点开即可扫。

> 实现细节：微信 CI 的 `qrcodeOutputDest` 写出的文件**扩展名是 .png 但内容是 JPEG**，
> 所以脚本按文件头魔数嗅探真实格式再写 data URI 的 MIME，照扩展名写会导致图片显示不出来。

**有时效**（约 25 分钟量级，以微信侧为准），过期重跑即可，重跑幂等。

可选环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PREVIEW_PAGE` | `pages/welcome/index/index` | 扫码直达页面（默认值以 `scripts/preview.js` 为准） |
| `PREVIEW_QUERY` | 空 | 页面参数 |
| `PREVIEW_SCENE` | 空 | 场景值 |

版本号与描述自动取 `package.json` 的 `version` + git 短 sha，`desc` 里能看出是哪次提交出的码。

### 3.2 上传开发版本（ci 模式 / miniprogram-ci）

```bash
# 门禁（P1–P6）是 upload.js 的第一条动作；npm run upload 就是 node scripts/upload.js
# 直连与走 npm 入口过的是同一道门（判据在仓库根 scripts/lib/miniprogram-preflight.js）
MINIPROGRAM_CI_PATH=<ci-dir>/node_modules npm run upload
```

上传产物是公众平台后台「**开发版本**」列表中的一条，**不是体验版**；
体验版须人工到 公众平台 → 版本管理 → 把该版本设为**体验版**，二维码才长期有效、可分给体验成员反复扫。

> 🔴 上传前**复核** `package.json` 的 `version`，不是「记得更新」就够：版本号唯一来源是出码目录的
> `apps/<app>/package.json`（`publish.js` 用它写 `cli upload -v`、`-d` 描述与 meta 的 `version`，
> **无任何交叉校验**），同机不同 worktree 可以差好几个版本号，读错目录**不会报任何错**。
> 复核与留证的三行命令见 §8.1「上传前版本复核」。
> 另：微信侧同一版本号只会有一条开发版本——同版本重传是**覆盖**（`✔ upload` 照常返回、desc 被改写），
> 既不会新增条目、也不能用来判定「上一次到底传没传」。判上传只认后台条目（见 §8.1）。

### 3.3 真机复验（别省）

**开发者工具里 OK ≠ 真机 OK。** 典型差异：SSE 分片行为、域名校验、`baseUrl` 指向。
预览码出来后必须真机扫码走一轮，尤其是涉及流式/卡片渲染的改动。

### 3.4 体验版设置步骤（人工）

上传产物只是「**开发版本**」后台条目，**不是体验版**。体验版须人工设置：

- **谁有权**：公众平台管理员 / 有「版本管理」权限的开发者（需先完成成员授权）。
- **完整后台入口**：`https://mp.weixin.qq.com/` → 管理 → 版本管理 → 开发版本 →
  选中目标版本 → 点击「设为体验版」。
- **前置检查**：`package.json` 版本已递增（微信要求递增，重复会被拒）；开发版本已上传
  （否则先 `npm run upload`）；`https://kedouai.com` 已在 request 合法域名登记。
- **体验成员配置**：公众平台 → 管理 → 成员管理 → 体验成员 → 添加（微信号）；谁能扫、
  上限以微信侧为准。只有开发者本人 + 体验成员能扫。
- **二维码**：用系统生成的标准二维码，**勿手填 path**：带 path 的旧码会一直生效，
  指向未注册页面会冷启动白屏（本包默认页为 `pages/home/index/index`）。
- **连哪个后端**：体验版连 `https://kedouai.com`（prod）。
- **验收项**：体验成员真机扫码，验证气泡对话 / NCE 书籍列表 / 头像昵称同步等核心链路。
- **有效期**：体验版二维码以微信侧为准（官方口径 7 天）。
- **失败怎么办**：扫码白屏先查二维码 path（是否手填、页面是否已注册/改名），
  再查 request 合法域名与 prod 后端是否可达；仍白屏才回到代码层。
- 分步指引：大橙子有 `npm run publish -- trial`（纯打印，零副作用）；**科豆没有 `publish.js`**，
  按上面逐条人工走（本包无等价打印命令，别跨包照抄）。

### 3.5 提交审核 → 发布正式版步骤（人工）

- **前置**：体验版已真机验收通过；prod 后端已发布（`https://kedouai.com`）；
  `dev.kedouai.com` 与 `kedouai.com` 均已登记 request 合法域名；AppSecret 已同步；
  隐私指引已声明并发布（见 §5.4）；版本号已递增。
- **提交审核**：公众平台 → 管理 → 版本管理 → 开发版本 → 提交审核；
  表单填类目 / 测试账号 / 备注。
- **审核时长**：以微信侧为准，可催审；不要假设「提交即上线」。
- **驳回处理**：按驳回原因修改 → 重新上传开发版本 → 重新提审。
- **发布**：审核通过后点击「发布」（全量或分阶段灰度）。
- **发布后真机验证**：正式版连 prod，确认不打到 dev。
  ⚠️ 体验版同样连 prod：设为体验版前就须确认 prod 后端、接口、合法域名、
  AppSecret 均已就绪，再用真机验证。
- **小程序侧回滚**：审核中可在「审核版本」区撤回审核；已发布可在
  公众平台 → 管理 → 版本管理 → 线上版本 → 版本回退（回到上一线上版本）。
- ⚠️ **后端服务回滚是另一条线**（§六：pm2 + `dist` 备份），不要与小程序版本回退混写。
- 分步指引：大橙子有 `npm run publish -- release`（纯打印，零副作用）；**科豆没有 `publish.js`**，
  按上面逐条人工走（本包无等价打印命令，别跨包照抄）。

---

## 四、常见误区

| 误区 | 事实 |
|---|---|
| 必须打开微信开发者工具才能上传 | ❌ 不需要。`miniprogram-ci` 直连微信后台，无头即可上传。`scripts/README.md` 里"开启服务端口"那条是陈旧说明 |
| 本机 `curl ifconfig.me` 的 IP 就是出口 IP | ❌ 不一定，尤其走代理时。以微信报错里的 IP 为准 |
| 预览码能一直用 | ❌ 有时效，过期重跑 |
| 改了源码直接出码就行 | ❌ 先对齐基线：§零之一「第 0 步」的 `fetch` + `merge --ff-only`（判据是 `HEAD` 与 `origin/master` **字面相等**），否则构建的是旧源码、账也对不上 |

---

## 五、排错表

| 报错 | 原因 | 处置 |
|---|---|---|
| `invalid ip: <微信报错中的 IP>`（`errCode -10008`，**现写法，报文里没有 `not in whitelist` 字样**）／`invalid ip x.x.x.x, not in whitelist`（旧写法） | 出码机出口 IP 未加白名单 | 把报错里的 IP 加进公众平台白名单；长期方案是换固定出口 IP 的执行机 |
| `TypeError: _lruCache is not a constructor` | pnpm 提升的 babel 与 ci 编译链冲突 | 用 `MINIPROGRAM_CI_PATH` 指向隔离安装的 `miniprogram-ci`（§2） |
| 私钥相关失败 | `private.key` 缺失或权限不对 | 按 §1.1 重新放置，并**跑完 §1.1 ③ 的三条自证命令**（`chmod 600` 只是其中一步，不是全部） |
| `41001 access_token missing` | **私钥与 appid 不配套 / 签名被拒**，不是「token 没配」（照字面查 token 会白跑） | 换用与该 appid 配套的 `private.key`（§1.1）；实测对照：仓库旧钥 → `errcode -1 / 41001`，配套新钥 → `errCode 0` |
| 版本号不合规 / 已存在 | `package.json` 版本未递增 | 升版本号后重跑 |
| 编译成功但扫码白屏 | 域名未配合法 / 代码本身问题 | 检查 §1.4 域名配置；真机调试看 vConsole |
| 能进首页、点「登录」失败并弹「登录失败，请重试」 | 后端 `MINI_PROGRAM_SECRET` 在微信侧失效 | 见 §5.1 |
| 后端日志 `invalid appsecret, rid: xxx` | AppSecret 被重置/停用，或填成了别的应用的 | 见 §5.1 |
| 扫码后白屏、vConsole/日志报 `page xxx 页面不存在` | 小程序码**手填了 path**，指向不存在或已改名的页面（包本身没问题） | 见 §5.2 |

### 5.1 登录失败：AppSecret 失效（真机点登录必现）

**判定三连**（能在一分钟内把问题从「前端/域名/后端」三选一定死）：

```bash
# 1) 网关是否能通 + 后端路由是否存在
curl -s -X POST https://<domain>/api/auth/miniprogram-login \
  -H 'Content-Type: application/json' -d '{"code":"probe-invalid-code"}'
# 2) 后端日志里有没有非探针的失败记录 —— 有，说明真机请求到达了后端
#    （即 request 合法域名已配好，问题不在域名）
pm2 logs auth-service --nostream | grep miniprogram-login
# 3) 直连微信验证凭据本身（不经过自己任何代码）
curl -s "https://api.weixin.qq.com/sns/jscode2session?appid=$MINI_PROGRAM_APP_ID\
&secret=$MINI_PROGRAM_SECRET&js_code=probe&grant_type=authorization_code"
```

| 微信返回 | 含义 |
|---|---|
| `{"errcode":40125,"errmsg":"invalid appsecret"}` | **凭据失效** —— 与放了多久、有没有重启无关，微信侧已不接受 |
| `{"errcode":40029,"errmsg":"invalid code"}` | ✅ 凭据有效（code 是假的，属预期） |

**处置**：公众平台 → 开发管理 → 开发设置 → 开发者密码(AppSecret) → 取当前值或重置 →
更新执行机上 `MINI_PROGRAM_SECRET` → **`pm2 restart auth-service`**（`dotenv` 在进程启动时读取，
改文件不重启不生效；且按既定禁项不用 `--update-env`）→ 重跑上面第 3 步确认返回 `invalid code`。

> ⚠️ `.env` 与 `servers/auth-service/.env` 都要一致（`auth-service` 的 cwd 在后者，两份都改最稳）。
> 这条同 `USER_SERVICE_KEY` 一样属**配置漂移**高危项：若流水线会下发 `.env.generated`，手工改的值会被冲掉。

### 5.2 扫码白屏：小程序码 path 参数指向不存在的页面

**这次真摔过**：开发版一切正常、体验版冷启动白屏，查遍域名/证书/登录/数据库/渲染层全绿，
最后靠一行日志定性 —— `pages/index/index 页面不存在`（`app.json` 里根本没有这一页）。

根因不在代码包：后台「工具 → 生成小程序码」允许**手填 path**，填了不存在或已改名的页面后，
微信冷启动照做 → 找不到页 → 白屏。标准体验版二维码本身不带 path，但带 path 的旧码会一直生效。

**先做二分，避免查错方向**（30 秒）：

1. 微信首页下拉 → 最近使用里直接点开小程序（不走码）→ 正常，则**实锤是码的 path 问题**
2. 仍白 → 才回到代码层排查

**处置**：公众平台 → 版本管理 → 体验版 → 用**系统生成的标准二维码**（不要手填 path）；
若必须用带 path 的码，`path` 必须是 `app.json` 注册过的页面（含分包，如
`packageTranslate/pages/translate/index/index`）。

**已加的防线**（PR #307）：
- `preview.js`：`pagePath` 不在注册列表里直接拒绝并打印可用页面；默认值改为 `pages/welcome/index/index`
- `upload.js`：上传前校验每个注册页面有实体文件（`.ts/.js` + `.wxml`）；上传成功打印 `pages[0]` 入口页并提示勿手填 path
- 两个脚本都从 **app.json** 读 `pages`（`project.config.json` 无此字段，读错会拿到空数组、校验形同虚设）

### 5.3 环境：不同版本连不同后端（别让正式版打到 dev）

`app.ts` 按 `wx.getAccountInfoSync().miniProgram.envVersion` 切换 `apiBase`：

| 运行环境 | envVersion | apiBase |
|---|---|---|
| 开发者工具 | (platform=devtools) | `https://dev.kedouai.com` |
| 开发版 | develop | `https://dev.kedouai.com` |
| 体验版 | trial | `https://kedouai.com` |
| **正式版** | release | `https://kedouai.com` |

> 🔴 文档漂移已订正（2026-11-10）：开发者工具一行原写一个 `http://` 开头的本地网关域名（已废弃），
> 与真源 `apps/dachengzi-minigram/app.ts` 的 `resolveApiBase()` 不符（该函数里该本地域名零命中，
> devtools 与 develop 走 dev 公网网关）。本表是 §九「9.1 环境对照」的真源。
> 2026-11-12 起 trial 体验版切到 prod（与 release 一致），仅 develop 预览码与开发者工具连 dev。

老基础库不支持该 API 时兜底 dev（宁可连错环境也不白屏）。

> ⚠️ **改 dev 的 AppSecret 时，prod 也要同步改**（同一 appid 同一份密钥，但两边 `.env` 独立）。
> prod 的 pm2 运行目录可能与部署目录不同名，先 `pm2 jlist` 看 `pm2_env.cwd` 再改，改完按 §5.1 复验。
> 否则会出现「体验版登录正常、正式版登录失败」的假象。

### 5.4 隐私校验：开 `__usePrivacyCheck__` 前必须声明齐全

`__usePrivacyCheck__: true` 是**全局开关**——开启后小程序内**所有**隐私接口都要经过校验，
且**只有在公众平台《用户隐私保护指引》里声明过的信息类型才放行**；未声明的会被微信硬性拦截
（不是报错，代码侧 `try/catch` 也救不回来）。

**顺序依赖（反了最难排查）**：先在后台声明并**发布** → 再开 `__usePrivacyCheck__`。
提前开 = 真机表现「不报错、也不执行」。

本仓库代码里用到的隐私接口与需声明的对应关系：

| 代码位置 | 接口 | 需声明的信息类型 |
|---|---|---|
| `services/asr.ts` | `wx.getRecorderManager` | 麦克风 |
| `services/ocr-api.ts`、`packageAssess` | `wx.chooseMedia` | 相册（图片/视频）、摄像头 |
| `packageAssess` | `wx.chooseMessageFile` | 文件 |
| `packageBianbian` | `wx.saveImageToPhotosAlbum` | 相册写入 |

> 结论：**只声明「麦克风」时不要开校验**——语音功能本身不受影响（不校验就照常录音），
> 但会连带打断变变保存图片、OCR/测评选图。补全声明并发布后再开。
>
> 代码侧已用 `wx.requirePrivacyAuthorize` 主动方式（`services/asr.ts`），
> 因此 `app.ts` 无需再注册 `wx.onNeedPrivacyAuthorization`。

### 5.5 「点一下麦克风也弹录音浮层」= 授权异步窗口期（按住说话语义被架空）

真机现象：轻点麦克风 → 录音浮层弹出且**停不下来**（直到 60s 上限），看起来像是"点击录音"，
与设计的"按住说话"不符。

根因链（2026-10-11 修复）：

1. `startAsr()` 里隐私协议 + 录音授权是 **await**（首次还会弹系统授权框，1s 量级）；
2. 旧实现在这段 await 期间状态仍是 `idle` → 手指已抬起，`touchend` 判定"不在 recording"直接 return；
3. 授权回来后录音才真正启动，而**没有任何人再给它结束信号** → 浮层悬挂。

修法（`services/asr.ts`，状态机见 `prototype/voice-input-spec.md`）：

- 按下即**同步**入 `preparing` 态（不等 await），touchend 才认得出"按下过但还没开麦"；
- 松手 / `touchcancel` / 页面卸载在 `preparing` 期间一律作废本次，授权回来不再开麦；
- 授权结果按会话缓存（`privacyOk` / `authOk`），二次按下不再被 await 卡住（"按了没反应"的次因）；
- 录音 <500ms 归为误触，提示改为动作导向的「按住麦克风说话，松手识别」。

> 判定口诀：**手指离开 = 本次结束**，代码里不允许存在"松手后才开麦"的路径。
> 三条不变量由 `tests/asr-hold.test.ts` 锁死（旧代码下 5 条用例全红）。

---

## 六、后端部署：把 dev 验证过的东西送到 prod

小程序连的后端（dev/prod）与小程序代码是**两条独立发布线**：开发版连 dev，体验版/正式版连 prod。
prod 落后时（曾落后 88 个提交）会出现「开发版有语音、体验版/正式版 404」。

**流程（可回滚优先）**：

1. **先备份**：`pm2 save` + 把要动的服务的 `dist/` 复制到 `/root/dist-backup-<ts>/`，
   并记录当前 HEAD（`git log --oneline -1`）。回滚 = 拷回 dist + restart
2. `git pull --ff-only`，确认 `git status` 无被挡（未跟踪的 `dist.bak-*` 之类会挡 pull，按需清理）
3. **看 migration 注释再决定跑不跑**：`migrations/` 下的文件可能是 DEPRECATED。
   例：`0013_music_agent_binding.sql` 头部写明「请勿执行」，且 `schema_migrations`
   里的"已执行"记录其实是**空跑**（UPDATE 命中 0 行）——
   **不要把 `schema_migrations` 当「已生效」证据，它只记「跑过」**
4. **只构建改动过的服务**：`git diff --name-only <旧HEAD> HEAD | grep -oE "^servers/[^/]+"` 看影响面；
   若服务 `package.json` 无变化则**不用 reinstall**
5. `pm2 restart <name>`（fork 单实例有秒级中断；cluster 才走 reload）。
   进程是旧 ecosystem 起的，`restart` 沿用现有配置，不受 `ecosystem.*.cjs` 拆分影响
6. **验证**：服务日志看路由注册（如 `AsrController {/ai/asr}`）；
   直连验证需临时 token——用 `jsonwebtoken` + `JWT_SECRET` 现签，
   payload 照抄 `auth.service.ts` 的 `{sub, username, roles, systems, sid, type:'access'}`，
   然后 `curl -H "Authorization: Bearer <token>" http://127.0.0.1:<port>/...`
   （端口从 `.env` 的 `PORT` 读，`pm2_env.env` 里没有——dotenv 是运行时加载的）

> ⚠️ `pm2 logs --lines N` 会混入历史日志（含几个月前的 ERROR），
> 判断"本次启动是否正常"要**带时间戳过滤**，别被旧 ERROR 误导。

---

## 七、变更历史

| 日期 | 变更 |
|---|---|
| 2026-10-10 | 初版。CI 脚本改造（PR #292）：二维码 `image` 落盘、版本读 `package.json`、支持 `PREVIEW_PAGE`、`MINIPROGRAM_CI_PATH` 依赖隔离 |
| 2026-10-11 | §5.1 登录失败判定三连（AppSecret 失效）；§5.2 扫码白屏 = 小程序码 path 指向不存在页面；§5.3 三环境 apiBase + prod 需同步改 AppSecret（PR #307） |
| 2026-10-11 | §5.4 隐私校验前置（全局生效 + 未声明即拦截 + 隐私接口↔声明类型对照）；§六 后端 prod 部署手法（备份优先、migration 需读注释、只构建改动服务、临时 token 验证法） |
| 2026-10-11 | §5.5 「点一下也弹录音浮层」= 授权异步窗口期；按住说话修复为 `preparing` 状态机（PR #312） |
| 2026-11-10 | §八 一键发布 `scripts/publish.js`（出码 + 推企业微信）；速查表补「出码 + 推企业微信」一行 |
| 2026-11-10 | `publish.js` 新增 `--mode cli|ci`：默认 cli（微信开发者工具 CLI，免 IP 白名单），ci 降级为 `--mode ci`；§1.3 修正白名单口径 |
| 2026-11-10 | 头部改为「同时适用两个包」；L1 标题覆盖版本管理；§5.3 修正 devtools apiBase 漂移（弃用的本地网关域名 → `https://dev.kedouai.com`，真源 `app.ts` 的 `resolveApiBase()`）；能力边界前置到速查表之后；新增 §3.4/§3.5 人工步骤、§九「版本管理指引（体验版 / 正式版）」；`publish.js` 新增 `trial` / `release` 纯打印零副作用子命令 |
| 2026-11-12 | trial 体验版 apiBase 由 dev 切到 prod（`resolveApiBase()`：trial/release → `https://kedouai.com`，develop/开发者工具保持 dev）；§3.4/§3.5/§5.3/§六/§9.1-9.3 与 `publish.js`/`preview.js`/README 体验版口径同步更新 |
| 2026-11-20 | 新增 §零之一「cli 三步与封装边界」（`publish.js` 的 cli 模式只做第三步 `preview`，不代做 `cli open` / 清编译缓存）；速查表补「cli 三步」行；补「命令真源唯一」blockquote |
| 2026-11-26 | 5 个出码 / 上传坑并入：§零之一 新增「第 0 步 · 基线对齐」（判据 `rev-parse HEAD` **严格等于** `origin/master`，锚点只认远端实时 ref）与 `spawn cli ENOENT` 判据（`export WECHAT_DEVTOOLS_CLI` 须与 `npm run publish` 同一条命令）；「动手前 4 项核对」①④ 判据化、去掉写死 worktree 数量；§3.1 / §四 弃 `git pull` 改 `fetch` + `merge --ff-only`；§3.2 / §8.1 版本复核留证、上传 receipt、禁「重传验版本」；§8.2 补 env 失败形态；§8.3 补「上传零落盘」；§9.2 补「上传成功 ≠ 有码可扫」 |
| 2026-12-11 | **三条一手实测订正（原句一律保留在原文位置加删除线 / 作废标注，不替换原文）**：① §零之一 三键术语错位 —— 原写「`projectList` 里注册的是上一次打开的项目目录」已证伪（实测该文件 870 B 只有 2 个绝对路径键、无 `/tmp`），改为三键表（`last_select` = 上次选择/打开 · `last_all_projects` = 最近打开项目们 · `projectList` = 已知项目表），§零之一 + 「动手前 4 项核对」④ 同步；**结论不变：`cli open` 仍必做**。② 「三步顺序不可省」证伪 —— 13:07 那轮 `OPEN`→`PREVIEW` 相隔 1.56 s、全日志 `CLEAN_CACHE` 计数 0、仍 compile 391ms 成功并落盘 47,206 B → 改为「`open` → `preview` 必要两步，`cache --clean` 可选清理（非必要 ≠ 应删）」；并补机制：`cli cache --clean compile` **不编译**（`compile` 是 `--clean` 的合法取值，负向探针 `__bogus__` 报 `Invalid values … Choices` + `exit 1`），且 `✔ cleancache` 在窗口不匹配时**静默空转照样 exit 0**；不存在的 `cli compile` 不补（19 子命令里没有）。③ 新增「`--qr-format` / `--qr-output` 必须写死」：`cli preview` 默认 `terminal` 不落文件，须 `--qr-format image --qr-output <项目内绝对路径>`（写 `/tmp` 报 code 17、100% 失败）；§零 速查表 / §零之一 末段 / 「cli 模式免白名单」段尾口径同步 |
| 2026-12-11 | §8.2 补「归档 / 分发的码图必须与**失效时刻**同条带分发」（`codegen-run2` 2026-12-11 实测的误判风险）：文件名 `cli-preview-qr-<YYYYMMDD-HHMMSS>.png` 的时间戳是**生成时刻、非失效时刻**，文案须写「预览码有效期至 `<T>`（**厂商口径** 25 分钟、**本仓库未实测**）」，不得只发图；同处把「有效期按 25 分钟口径」补上「厂商口径、未实测」限定（`t₀` 双源可证 = png mtime `13:07:39` / IDE `progressSuccess 13:07:39.098`，`Δ`=25min 从未测量）；§零之一 默认可复制形态后加一行指针 |

---

## 八、出码 / 上传 / 推企业微信 + 版本指引（`scripts/publish.js`）

在 §三「日常出码」之上加一层编排：出完码自动把二维码 + 说明推到你自己的企业微信，
不用再手工把 `.ci-output/preview-qr.png` 搬到 IM 里发。

### 8.1 命令

```bash
# 出预览码 → 推企业微信（默认 cli 模式，免白名单，发第一个群，如公司群）
npm run publish -- preview

# 指定会话 / 只出码不推送
npm run publish -- preview --to <会话名>
npm run publish -- preview --no-push

# 上传开发版本（默认 cli 模式，需后台手动设为体验版）；--notify 时推一条 markdown 通知
npm run publish -- upload --notify

# 把已生成的二维码单独推到企业微信（不重新出码）
npm run publish -- push <二维码png> --to <会话名>

# 打印「设为体验版」/「提交审核 → 发布正式版」人工分步指引（纯打印、零副作用）
npm run publish -- trial
npm run publish -- release

# ---- 走 miniprogram-ci（执行机固定出口 IP 已配白名单时）----
MINIPROGRAM_CI_PATH=<ci-dir>/node_modules npm run publish -- preview --mode ci
MINIPROGRAM_CI_PATH=<ci-dir>/node_modules npm run publish -- upload --mode ci
# ci 模式才支持 --page 直达页
MINIPROGRAM_CI_PATH=<ci-dir>/node_modules npm run publish -- preview --mode ci --page pages/chat/index/index
```

🔴 **上传前版本复核（必做，并留证）**

版本号唯一来源是出码目录的 `apps/<app>/package.json`：`publish.js` 用它写 `cli upload -v`、`-d` 描述与 meta 的 `version`，**无任何交叉校验**。同机不同 worktree 的版本号可以差好几个，读错目录不会有任何报错。

```bash
pwd                                                    # 期望：出码目录，不是主 worktree
grep -n '"version"' apps/<app>/package.json            # 期望 == 本次目标版本
git rev-parse --short HEAD                             # 期望 == origin/master（见 §零之一 第 0 步）
```

上面三行输出必须**原样写进发布回执**。上传是长期留存的审计凭证（不像预览码 25 分钟失效），版本号或 sha 错了无法靠「重出一张码」补救，只能再传一版。

🔴 **上传后留 receipt（唯一可复核凭证）**

`scripts/publish.js` 的 `cmdUpload`（upload 分支）与 `scripts/upload.js` **均零 fs 写** —— 上传成功与失败在文件系统上**长得一样**（都是「没有新文件」）。`.ci-output/` 里的 `cli-preview-qr.png` / `cli-preview-qr.meta.json` 是 **preview 专属**产物（只有 `cmdPreview` 写），**不能当 upload 凭据**。故上传结束必须由执行者落一份：

```json
// apps/<app>/.ci-output/upload-receipt-<version>-<sha>.json（字段缺一不算完成）
{ "version": "…", "gitSha": "…", "originMasterSha": "…", "appid": "…", "cwd": "…",
  "startedAt": "…", "finishedAt": "…", "exitCode": 0,
  "cliStdoutTail": "<最后 20 行>", "verdict": "uploaded | failed" }
```

判据：**没有 receipt ≠ 没上传；有回执 md ≠ 传成功** —— 两者都必须与后台条目交叉核对。
**唯一 upload 凭据 = 后台「开发版本」条目的 desc**。

🔴 **禁止的验证姿势**：不要「再跑一次 `upload`，看是否报『版本已存在』」来验证上一次是否传成功 ——
开发者工具 CLI 无列版本子命令（见本手册「能力边界」），同版本重传是**覆盖**、只会再吐一次 `✔ upload`，
既区分不了「原本就成功」与「这次才成功」，还会污染审计记录。
**唯一权威口径**：`https://mp.weixin.qq.com/` → 管理 → 版本管理 → **开发版本** 是否有该版本号条目（人工截图留证）。

### 8.2 推送链路与前置

```
出码（cli: cli preview → .ci-output/cli-preview-qr.png；ci: preview.js → .ci-output/preview-qr.png）
  → wecom-cli media upload（上传图片，拿 media_id）
  → wecom-cli message aibot send（先发 markdown 说明，再发图片）
```

- **授权**：`wecom-cli auth show --status` 须为 `authorized`（一次性，掉授权时按 `wecomcli-shared` 走初始化）。
- **cli 模式前置**：微信开发者工具已登录（`cli islogin` → `{"login":true}`），
  CLI 路径通过环境变量 `WECHAT_DEVTOOLS_CLI` 或 PATH 中的 `cli` 解析（脚本不硬编码）。
  两者都没有时 `resolveCliBinary()` 回落**字面量 `'cli'`**，报 `spawn cli ENOENT`；须在跑
  `npm run publish` 的**同一条 shell 命令**里先 `export`（~~三步~~ 出码链代码块见 §零之一）。
- **ci 模式前置**：`MINIPROGRAM_CI_PATH` + `private.key` + 出口 IP 白名单（见 §1.3）。
- **目标会话**：`--to` 按会话名精确匹配（每次发送前现查 `sessions list`，不缓存）；缺省取第一个群（如公司群），
  `--to <会话名>` 指定；无群时回退第一个单聊。
- **说明文案**：一行「小程序开发版预览二维码 v<版本> · 有效期至 <时间>」，取自 png 同名的 `.meta.json`
  （ci 模式由 `preview.js` 产出；cli 模式由 `publish.js` 自拼——版本取 `package.json.version`、
  有效期按 25 分钟口径（**厂商口径，本仓库未实测**）；meta 缺失时兜底为「小程序开发版预览二维码（扫码体验）」）。
- 🔴 **归档 / 分发的码图，必须与「失效时刻」同条带分发**：文件名 `cli-preview-qr-<YYYYMMDD-HHMMSS>.png`
  里的时间戳是**生成时刻、不是失效时刻**；运维口径为 25 分钟（**厂商口径，本仓库未实测**）。
  ⇒ 推送 / 归档的文案必须写 **「预览码有效期至 <T>（厂商口径 25 分钟，未实测）」**，**不得只发图**。
  > 理由（强度照此，不要拔高）：图会在聊天记录里永久留存，码有寿命。三小时后有人翻旧图扫，得到「已失效」——
  > 极可能被判成「构建坏了」，进而在错误的轴上排查一天。
  > ⚠️ 生成时刻 `t₀` 双源可证（png mtime `13:07:39` / IDE 日志 `progressSuccess 13:07:39.098`），
  > 但 **`Δ` = 25 分钟本单从未测量**（唯一检验路径 = 过期后扫一次看是否真失效，2026-12-11 这单没做）。
  > 故往来文案一律写「厂商口径、未实测」，**不写成客观事实**，也不写死具体分钟数为「保证值」。
  > ⚠️ 同理别用 `.ci-output/cli-preview-qr.png` 这类**固定路径**做凭证（30 分钟内会被覆写 3 次，见 §S5）。

### 8.3 边界（务必知道）

- **cli vs ci**：默认 cli 模式免白名单，本机即可出码并推送（无需固定 IP）；`--mode ci`
  才受 §1.3 白名单约束，建议在固定 IP 执行机跑。cli 模式暂不支持 `--page` 直达页
  （出的是默认入口页二维码），`--page` 仅对 `--mode ci` 生效。
- **`media upload` 的类型对齐**：二维码图上传后自动识别为 `image`，发送时用 `msg_type=image`；
  不要拿 `file` 类型发二维码。
- **只到「上传开发版本」为止**：`upload`（cli/ci）只能把代码传到微信后台成为「开发版本」条目，
  **不会**提交审核、也**不会**设为体验版；「设为体验版 → 提交审核 → 发布」微信不向自建小程序
  开放服务端接口，须人工在公众平台操作（能力边界见本手册顶部「速查表之后」的 🔴 说明，
  完整分步指引见 §九）。脚本不代做、也不会自称已推进到体验版 / 正式版。
- 🔴 **上传零落盘**：`cmdUpload` 与 `scripts/upload.js` 都不写任何文件，上传成功 / 失败在文件系统上
  **无区别**；`.ci-output/` 里的文件都是**预览码**产物（`*.meta.json` 只服务 `cmdPreview`，
  不能当 upload 凭据）。审计只认 `upload-receipt-*.json` + 后台「开发版本」条目的 desc，
  不认「重跑一次没报错」，也不认「回执 md 写了成功」（见 §8.1）。

---

## 九、版本管理指引（体验版 / 正式版）

🔴 **本章总纲**：微信不向自建小程序开放「设为体验版 / 提交审核 / 发布」的服务端接口。
本手册所有脚本只到「上传开发版本」为止；以下均为**微信公众平台人工步骤**，脚本不代做、
也不会自称已推进到体验版 / 正式版。`trial` / `release` 两个子命令只打印分步指引，零副作用。

**官方流程（人工）**：上传开发版本 → 公众平台 → 管理 → 版本管理 → 开发版本 →
① 设为体验版 **或** ② 提交审核 →（审核通过后）→ 点击发布（全量 / 分阶段）。

### 9.1 四档版本与环境对照（术语唯一口径，不得混用）

| 名称 | 怎么来 | 谁能用 | 连哪个后端（**以 `apps/dachengzi-minigram/app.ts` 的 resolveApiBase() 为准**） | 长期可扫的码 |
|---|---|---|---|---|
| **开发版** | 本地 `cli preview` 出的二维码，推企业微信 | 开发者本人 + 体验成员（约 25 分钟） | `https://dev.kedouai.com`（dev） | ❌ 25 分钟预览码，过期重跑 |
| **开发版本** | 本地 `cli upload` 传到公众平台后台「开发版本」列表的条目 | —（后台条目，非二维码） | —（后台条目） | ❌ 长期存在，但须人工设为体验版或提审 |
| **体验版** | 公众平台**人工**把开发版本设为体验版 | 体验成员 | `https://kedouai.com`（prod） | ✅ 系统生成的体验版二维码，官方口径 7 天 |
| **正式版** | 公众平台**人工**提交审核 → 审核通过 → 发布 | 线上用户 | `https://kedouai.com`（prod） | —（线上版本，用户从微信入口进入） |

> 两个小程序包共用 dev/prod 域名，但**默认页与页面路径各包独立**；本包默认页为 `pages/home/index/index`。

🔴 禁止：把「开发版本」写成「体验版」、把「体验版」写成「正式版」；也禁止在文案里
声称脚本已完成后台版本推进或线上生效。envVersion 与 apiBase 的逐档对应见 §5.3。

### 9.2 常见混淆（自足表述，不跨包归因）

| 说法 | 正确口径 |
|---|---|
| 二维码 | 长期可扫的是「公众平台设为体验版后由系统生成的体验版二维码」（官方口径 7 天）；本地 cli preview 出的 25 分钟码是开发版预览码，两者不是同一个东西。 |
| 上传产物 | `npm run publish -- upload` 的产物是公众平台后台「开发版本」条目，不是体验版；设为体验版须人工点。 |
| 上传成功 = 有码可扫 | ❌ 两者不同。`cli upload` 产出的「开发版本」是**后台条目、没有二维码**；微信「发现 → 小程序」里能搜到的只有**正式版**。预览码过期后**不要去微信里搜**（搜不到，也别据此判「发布失败」）——重跑 §零之一 的 `open` → `preview`（~~原文写「三步」~~，`cache --clean` 只是可选清理）；要长期码就让后台把该版本设为体验版。 |
| 体验版连 prod | ⚠️ 体验版直连 prod：设为体验版前就须确认 prod 后端、接口、合法域名、AppSecret 均已就绪，再用真机验证。 |
| 手填 path | 用公众平台自动生成二维码，勿手填 path：带 path 的旧码会一直生效，指向未注册页面会冷启动白屏（本包默认页为 `pages/home/index/index`）。 |
| 小程序码 path 手填白屏 | 扫码白屏先查二维码 path，再查 request 合法域名；排查手法见 §5.2（二分：微信首页下拉直接点开小程序）。 |
| 后端回滚 | 小程序侧「版本回退 / 撤回审核」与后端服务回滚（§六 pm2 + `dist` 备份）是两条独立的线，不要混写。 |

### 9.3 入口、顺序、权限与验收一览

| 项 | 体验版 | 正式版 |
|---|---|---|
| 顺序 | 上传开发版本 → 设为体验版（可选） | 上传开发版本 → 提交审核 → 审核通过 → 发布 |
| 谁有权 | 公众平台管理员 / 有「版本管理」权限的开发者（需先完成成员授权） | 同左，且需审核通过 |
| 完整后台入口 | `https://mp.weixin.qq.com/` → 管理 → 版本管理 → 开发版本 → 设为体验版 | 同页 → 提交审核 →（审核通过）→ 发布 |
| 体验成员 | 管理 → 成员管理 → 体验成员 → 添加（谁能扫、上限以微信侧为准） | 线上用户，无需配置体验成员 |
| 连哪个后端 | `https://kedouai.com`（prod） | `https://kedouai.com`（prod） |
| 二维码 | 系统生成的标准码，勿手填 path，官方口径 7 天 | 线上版本，无「二维码」概念 |
| 审核时长 | — | 以微信侧为准，可催审；驳回按原因修改 → 重新上传 → 重新提审 |
| 发布方式 | 点击「设为体验版」 | 点击「发布」（全量或分阶段灰度） |
| 发布后验证 | 体验成员真机扫码走核心链路 | 正式版真机验证连 prod、不打到 dev |
| 回滚 | 重新选另一开发版本设为体验版 | 撤回审核 / 线上版本 → 版本回退（回到上一线上版本） |
| 谁验收 | 体验成员（开发者本人 + 体验成员） | 线上用户；研发做发布后真机验证 |

分步指引命令：`npm run publish -- trial` / `npm run publish -- release`（均纯打印、零副作用）。
