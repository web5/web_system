# 设计方案 · fangcun-work-module

> 状态：已评审确认 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)（需求与验收判据的单一事实源，本文件不复述）

## 0. 结论先行

三块各自独立、都能单独降级：**app 启动**走 `execFile('open',['-b',id])`（白名单 + 探测），**待办**直接读写 `00-中枢/待办.md`（不建表），**文件导航**复用现有树/预览与索引 mtime。全部不依赖登录、不联网。

## 1. 方案对比：待办存哪

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 只存 md | UI 直接读写 `待办.md` | 并发写需自处理；解析要容错 | **选**：可被索引、用户可手改、AI 可读 |
| B 只存 SQLite | 表 + UI | md 与库两套真相，必漂移 | 不选 |
| C 库 + md 投影 | 库为准，导出 md | 要处理双向冲突 | 不选（V1 过度设计） |

## 2. 数据与接口

```ts
// 白名单（内置，只读）
const APP_CATALOG = [
  { id: 'wecom',  name: '企业微信', bundleHints: ['WeWork', 'com.tencent.WeWorkMac'] },
  { id: 'feishu', name: '飞书',     bundleHints: ['Feishu', 'Lark'] },
  { id: 'tencent-meeting', name: '腾讯会议', bundleHints: ['TencentMeeting', 'wemeetapp'] },
  { id: 'dingtalk', name: '钉钉',   bundleHints: ['DingTalk'] },
  { id: 'wps',    name: 'WPS',      bundleHints: ['wpsoffice', 'WPS Office'] },
  { id: 'notes',  name: '备忘录',   bundle: 'com.apple.Notes' },
];
// hints 只用于「找到 .app 再读 Info.plist 得真实 CFBundleIdentifier」，不当作 id 直接用

handle('apps:probe', () -> { apps: Array<{ id, name, installed, bundleId?, path? }> })
handle('apps:launch', { id }) -> { ok, error? }     // 校验白名单 + installed
handle('todos:read', () -> { today: Todo[], week: Todo[], later: Todo[], rawPath })
handle('todos:toggle', { lineKey }) -> { ok }
handle('todos:add', { text, due?, link? }) -> { ok, todo }
handle('work:recent', { dir? }) -> { files: Array<{ path, mtime, name }> }
```

`lineKey` = 该行的稳定标识（`due + 文本哈希`），**不用行号**（行号会被插入打乱）。

## 3. 关键流程

1. 进入模块：并行 `apps:probe`（异步）、`todos:read`、`work:recent` → 骨架 → 依次填充。
2. 点 app：主进程校验白名单与 installed → `execFile` → 审计。
3. 勾选待办：`todos:toggle` → 读文件 → 按 `lineKey` 定位行 → 翻转 `[ ]`/`[x]` → 原子写（tmp+rename）+ `.bak`。
4. 新增待办：在「今天」段末尾插入 `- [ ] 文本 @YYYY-MM-DD`。
5. 会议条：读 `00-中枢/日历.md`（若存在）→ 未来 24h 内最近一条 → 倒数；`joinUrl` 走 `shell.openExternal`。

## 4. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P1 | 待办读/勾/增 + 文件最近列表 | 勾选后 md 只变一行、可被 `kb.search` 命中 |
| P2 | app 探测 + 启动 + 审计 + 白名单外拒绝 | 点击 2s 内启动；伪造 id 被拒 |
| P3 | 目录 pin + 会议条 + 管理常用工具 | pin 后入口常驻；会议条可加入 |

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | 待办只改一行、其它不变 | 单测：快照对比（原子写 + `.bak`） |
| V2 | 解析容错 | 单测：格式坏的 md → 不覆盖、提示、原文保留 |
| V3 | 白名单外启动被拒 | 单测：伪造 id/路径 → `ok:false` + 审计 |
| V4 | 未安装灰卡 | 冒烟：注入探测结果 → 灰卡 + 「未安装」 |
| V5 | 最近文件按 mtime | 单测：3 文件不同 mtime → 顺序正确 |

## 6. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| bundle id 猜错导致启动失败 | 各家改名 | 探测 Info.plist；失败给「无法识别」而非静默 |
| 待办并发写丢内容 | AI 与用户同时改 | 读-改-写 + 行级定位 + `.bak`；检测到 mtime 变动则重读重放 |
| 用户把 `待办.md` 改成表格式 | 手改 | 容错解析；无法识别时保留原文 + 提示，不覆盖 |
| 启动器被滥用（任意程序） | 新加白名单项 | 白名单只在代码内维护，UI 只能启停内置项，不能输入路径 |
