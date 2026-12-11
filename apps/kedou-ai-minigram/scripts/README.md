# 微信小程序打包脚本

> 📘 **完整出码手册（前置条件 / 依赖隔离 / 排错）见
> [docs/miniprogram/release-runbook.md](../../../docs/miniprogram/release-runbook.md)。**
> 本文件只讲脚本本身的用法；IP 白名单、`MINIPROGRAM_CI_PATH` 为什么必须配、报错怎么查都在手册里。

## 安装依赖

```bash
npm install
```

## 配置

### 1. 设置 AppID

在 `scripts/preview.js` 和 `scripts/upload.js` 中，将 `your-appid` 替换为你的小程序 AppID：

```javascript
const config = {
  appid: 'wx1234567890abcdef', // 替换这里
  ...
};
```

### 2. 获取私钥

1. 登录 [微信公众平台](https://mp.weixin.qq.com/)
2. 进入「开发」→「开发管理」→「开发设置」
3. 找到「小程序代码上传」部分
4. 点击「生成密钥」下载私钥
5. 保存为 `apps/kedou-ai-minigram/private.key`

🔴 **私钥不应放在项目根。** 项目根就是**打包根**（`miniprogramRoot` 缺省时），放这里的文件会不会进包
**只看 `packOptions.ignore`，不看 `.gitignore`** —— 后者只管 git，管不了打包，这是两件事。
根治方向：私钥放**仓外 / 包外**目录、用环境变量把路径传给脚本。但当前
`scripts/preview.js:89` / `scripts/upload.js:65` 把私钥路径**硬编码在包根**（无 env 覆盖），
ci 模式暂时只能放这里。

> ⚠️ **过渡态声明（必读 —— 别把下面这套当成合格态）**
>
> 1. **现状**：私钥仍在包根，靠 `packOptions.ignore` + `.gitignore` **双层排除**，再用三条自证命令兜住。
> 2. **这不是合格态，是过渡态**：只要本 app 的 `project.config.json` 里那条
>    `{"type":"file","value":"private.key"}` 被删掉，私钥**立刻进包**。
> 3. **根治方向**：移出包外 + `MINIPROGRAM_PRIVATE_KEY_PATH` 环境变量 —— **当前代码不支持**
>    （`scripts/preview.js:89`、`scripts/upload.js:65` 硬编码包根、**无 `process.env` 覆盖**）
>    ⇒ 台账 **#9100** 的根治要求**尚未满足**，不得写成「已满足」。

**⇒ 一旦放在包根，下面三条必须同时成立，缺任一条就是泄露：**

**① 打包闸门 —— `project.config.json` 的 `packOptions.ignore` 有显式 file 条目**

```json
{ "packOptions": { "ignore": [ { "type": "file", "value": "private.key" } ] } }
```

（`{"type":"suffix","value":".key"}` 亦可。出码门禁 P2 **只在私钥确实位于包根时**才核这条规则还在不在
（ci 模式下缺规则即变红）；**私钥一旦不在包根，P2 就不再核这条规则**（静默通过），那时唯一机器保障是
静态测试 `apps/dachengzi-minigram/tests/pack-ignore-key.test.ts` —— 该文件用 `it.each(REQUIRED_APPS)`
**同时覆盖科豆与大橙子两个包**，不在本包 `tests/` 下。）

**② 版本闸门 —— `.gitignore` 命中**

```gitignore
apps/kedou-ai-minigram/private.key*
*.key
*.pem
```

**③ 落盘后自证三条（逐条看 RC / 输出，不看就对等于没防）**

```bash
chmod 600 apps/kedou-ai-minigram/private.key
git ls-files --error-unmatch apps/kedou-ai-minigram/private.key   # 必须 RC=1（从未入库）
git log --oneline --all -- apps/kedou-ai-minigram/private.key      # 必须 0 条（无历史）
git check-ignore -v apps/kedou-ai-minigram/private.key             # 必须打印命中规则
```

漏 ① 私钥**随包上传**、进包体可被下载解包 —— 当场泄露，且微信不支持回退已发版本；
漏 ② 一句 `git add .` 就入库，**永久留在历史里**（删文件删不掉，要 rewrite + 强推 + 通知所有克隆）；
漏 ③ 则「以为安全」只是没验：「现在没提交」≠「从来没提交过」，`.gitignore` 也拦不住 `git add -f`。
完整版见 `docs/miniprogram/release-runbook.md` §1.1。

### 3.（可选）开启开发者工具服务端口

**CI 出码不需要它** —— `miniprogram-ci` 直连微信后台，不开开发者工具也能编译上传。
仅在需要用图形界面调试时才开：设置 → 安全设置 → 服务端口。

## 使用

### 预览

```bash
npm run preview
```

预览成功后会生成 `preview-qrcode.png` 二维码，用微信扫描即可预览。

### 上传

```bash
npm run upload
```

上传成功后会输出版本号，然后到微信公众平台提交审核。

## 本地测试（draw.test.js · E2E）

`tests/draw.test.js` 是依赖微信开发者工具 CLI 的 E2E 套件（会拉起 GUI 进程）。本机跑法：

```bash
cd apps/kedou-ai-minigram
npx jest tests/draw.test.js --config tests/jest.config.js --runInBand
```

若出现 **用例全 PASS 但 Jest 进程卡住不退出**（open handles），加 `--forceExit` 即可正常退出（实测 ~5.8s）：

```bash
npx jest tests/draw.test.js --config tests/jest.config.js --runInBand --forceExit
```

- 根因：第三方库 `miniprogram-automator` 的 `Launcher.launch()` 在 `checkVersion()` 抛错时，spawn 的 CLI 子进程无回收路径，属已知句柄泄漏。
- **CI 上无微信开发者工具，不存在此问题**，因此无需、也不应全局加 `--forceExit`。
- 台账 **9200** 已按「已知取舍」关闭：这里仅作本机开发体验注明，**不改 `package.json` 的 `test` 脚本**（避免掩盖 CI 里真实的 open-handle 泄漏）。

## 注意事项

- **不需要**打开微信开发者工具，也不需要它登录（见 §配置 3）
- 上传前请先更新 `package.json` 中的版本号（微信要求递增，重复会被拒）
- 确保已在微信公众平台配置项目成员 / 体验成员
- **在固定出口 IP 的执行机上出码**，不要在本机出（本机公网 IP 会变，白名单维护不动）
- 二维码落在 `.ci-output/preview-qr.png`（已 gitignore），**有时效**，过期重跑
