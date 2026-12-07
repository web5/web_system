#!/usr/bin/env node
/**
 * 校验 .github/workflows/{auto-pr,auto-merge}.yml —— 语法 + 行为 +（可选）线上 GraphQL schema
 *
 * 为什么要这个脚本（两条都是 2026-10-23 真实踩过的，且都靠人眼看日志发现不了）：
 *
 *  1. `github.rest.pulls.enableAutoMerge` 在 octokit 里**不存在**（#396）。抛 TypeError
 *     被 catch 成 warning → job 恒绿 → 「PR 全绿自动合入」这条承诺从未生效过。
 *     → 用例 1–4：mock 出「挂上 / 已挂 / 已合并 / mutation 名被改错」四种情形，
 *       负向必须让 auto-merge 判红，否则静默会再来一次。
 *
 *  2. `expectedHeadOid` 要 `GitObjectID!`，写成 `String!` 线上必挂（#409）；而 mock 对
 *     GraphQL 变量类型**照单全收**，当时三个用例全绿。→ 用例 8 做静态断言（离线可跑），
 *     `--schema` 再拿 introspection 对准线上真 schema（这是唯一能证明"方法真的存在"的手段）。
 *
 * 用法：
 *   node scripts/verify-workflows.mjs            # 离线：YAML + 脚本语法 + mock 行为
 *   node scripts/verify-workflows.mjs --schema   # 额外核线上 schema（需 gh 已登录）
 *   node scripts/verify-workflows.mjs --verbose  # 打印每个用例的日志细节
 * 退出码：0 全通过 / 1 有失败项
 *
 * 明确不做 → 已接 CI（2026-12-07 订正）：
 *  - CI 已接：`quality-gate.yml` 的独立 job「workflow 断言（verify-workflows）」（#768 / 342a5170）
 *    会跑离线用例；但它**不是必需检查** ⇒ 强度是「会红、但能合」。
 *  - `--schema` 那层需 gh 认证与联网，确实不进 CI，只在本地跑。
 *  - 不 mock GraphQL 的 schema 校验本身（做不到：假 graphql 只会照单全收），
 *    所以用例静态断言与 `--schema` 是**并列的两层**，缺一层就等于没测。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// 可选 YAML 库用 require 探测（两者在本仓库都只是传递依赖），ESM 下没有 require 故自建一个。
const require = createRequire(import.meta.url);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WF_DIR = path.join(ROOT, '.github/workflows');
const FILES = ['auto-pr.yml', 'auto-merge.yml'];

const argv = process.argv.slice(2);
if (argv.includes('-h') || argv.includes('--help')) {
  console.log(
    'usage: node scripts/verify-workflows.mjs [--schema] [--verbose]\n' +
      '  --schema   核对线上 GraphQL schema（需 gh 已登录；不加则只跑离线用例）\n' +
      '  --verbose  打印每个用例的 mock 日志',
  );
  process.exit(0);
}
const WITH_SCHEMA = argv.includes('--schema');
const VERBOSE = argv.includes('--verbose');
// 变异验证开关（只改内存里的 workflow 文本，不改磁盘文件）：
//   WF_MUTATE=no-unstable-classification  拆掉 unstable 分类 →「unstable 可恢复」用例应转红
//   WF_MUTATE=no-setfailed                把 setFailed 降级成 warning →「真失败判红」用例应转红
//   WF_MUTATE=any-unstable-error          分类退回「拼接串命中任一 unstable 即算时序」→ P2 混合错误用例应转红
//   WF_MUTATE=no-sync-step-guard          去掉同步 step 的 pull_request 守卫 → P1 workflow_run 跳过用例应转红
// 用法：WF_MUTATE=<name> node scripts/verify-workflows.mjs
const MUTATE = process.env.WF_MUTATE || '';

// ─────────────────────────── 断言收集 ───────────────────────────
const results = [];
function t(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  if (VERBOSE && detail) console.log(`   · ${name}: ${detail}`);
  return !!ok;
}

// ─────────────────────────── 1. YAML 解析 ───────────────────────────
// 依赖阶梯而不是硬写一个库：js-yaml / yaml 在本仓库都只是传递依赖（没有显式声明），
// 换 lockfile 就可能被提掉；两者都没有时退回 ruby（macOS 与 ubuntu-latest 均自带）。
function checkYaml(file) {
  const abs = path.join(WF_DIR, file);
  for (const [mod, parse] of [
    ['js-yaml', (m) => m.load(fs.readFileSync(abs, 'utf8'))],
    ['yaml', (m) => m.parse(fs.readFileSync(abs, 'utf8'))],
  ]) {
    let m;
    try {
      m = require(mod);
    } catch (e) {
      if (e && e.code === 'MODULE_NOT_FOUND') continue;
      throw e;
    }
    parse(m); // 语法错会抛，交给调用方判 FAIL
    return mod;
  }
  execSync(`ruby -ryaml -e 'YAML.load_file(${JSON.stringify(abs)})'`, { stdio: 'pipe' });
  return 'ruby';
}

for (const f of FILES) {
  try {
    const via = checkYaml(f);
    t(`yaml:${f}`, true, `通过（${via}）`);
  } catch (e) {
    t(`yaml:${f}`, false, String(e.message || e).split('\n')[0]);
  }
}

// ─────────────────────────── 2. 抽 script: | 块并查语法 ───────────────────────────
function extractScripts(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)script:\s*\|\s*$/);
    if (!m) continue;
    const indent = m[1].length;
    const buf = [];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() === '') {
        buf.push('');
        continue;
      }
      if (l.match(/^\s*/)[0].length <= indent) break;
      buf.push(l);
    }
    out.push(buf.join('\n'));
  }
  return out;
}

const texts = {};
const blocks = {};
for (const f of FILES) {
  texts[f] = fs.readFileSync(path.join(WF_DIR, f), 'utf8');
  if (f === 'auto-merge.yml' && MUTATE) {
    const before = texts[f];
    if (MUTATE === 'no-unstable-classification') {
      // 让「时序性 unstable」落到真失败分支 —— 复现自锁（failed check 回流）
      texts[f] = texts[f].replace(
        /const isUnstable = \([^)]*\) => \{[^\n]*\};/,
        'const isUnstable = () => false;',
      );
    } else if (MUTATE === 'no-setfailed') {
      // 复现 #396：把判红降级为 warning → 全绿静默不合
      texts[f] = texts[f].replace(/core\.setFailed\(/g, 'core.warning(');
    } else if (MUTATE === 'any-unstable-error') {
      // 复现 P2 补丁前的判据：拼接串命中任一 unstable 就算时序 → 混合错误里真失败被吞
      texts[f] = texts[f].replace(
        /const isUnstable = \(e\) => \{[^\n]*\};/,
        'const isUnstable = (e) => /unstable status/i.test(errText(e));',
      );
    } else if (MUTATE === 'no-sync-step-guard') {
      // 复现 P1 补丁前：同步 step 没有 step 级 if → workflow_run 下直接执行并崩
      texts[f] = texts[f].replace(/^\s*if:\s*github\.event_name == 'pull_request'\s*$\n?/m, '');
    } else {
      throw new Error(`未知 WF_MUTATE=${MUTATE}`);
    }
    if (texts[f] === before) throw new Error(`WF_MUTATE=${MUTATE} 未命中任何变异点（判据文本已漂移？）`);
  }
  blocks[f] = extractScripts(texts[f]);
  blocks[f].forEach((s, i) => {
    try {
      new vm.Script(`(async () => {\n${s}\n})`); // 包 async 体：块里有顶层 await
      t(`syntax:${f}#${i}`, true, `${s.split('\n').length} 行`);
    } catch (e) {
      t(`syntax:${f}#${i}`, false, e.message);
    }
  });
}

// 按内容定位块，不用下标 —— 加一个 step 就会让 blocks[1] 静默指错，而"测了别的东西"
// 和"测过了"在输出上长得一样。
const findBlock = (file, needle) => (blocks[file] || []).find((s) => s.includes(needle));
const enableMerge = findBlock('auto-merge.yml', 'enablePullRequestAutoMerge');
const syncBlock = findBlock('auto-merge.yml', 'updatePullRequestBranch');
const prBlock = findBlock('auto-pr.yml', 'enablePullRequestAutoMerge');

t('blocks:auto-merge 的挂合入块', !!enableMerge, enableMerge ? '已定位' : '找不到含 enablePullRequestAutoMerge 的 script 块');
t('blocks:auto-merge 的同步块', !!syncBlock, syncBlock ? '已定位' : '找不到含 updatePullRequestBranch 的 script 块');
t('blocks:auto-pr 的 script 块', !!prBlock, prBlock ? '已定位' : '找不到含 enablePullRequestAutoMerge 的 script 块');

// ── 补修 P1（2026-11-25）：step 级 if 守卫的静态定位 + 事件求值 ──
// GitHub Actions 的 step 级 `if` 不会被本 harness 的 VM 执行（VM 只跑 script: | 块），
// 所以必须把这段表达式当「代码」求值：设 github.event_name 后跑一遍，看 step 会不会被跳过。
function stepGuard(file, stepName) {
  const lines = (texts[file] || '').split('\n');
  const start = lines.findIndex((l) => l.includes(`- name: ${stepName}`));
  if (start < 0) return null;
  const baseIndent = (lines[start].match(/^\s*/) || [''])[0].length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const l = lines[i];
    const stripped = l.trim();
    if (!stripped || stripped.startsWith('#')) continue;
    const indent = (l.match(/^\s*/) || [''])[0].length;
    if (indent <= baseIndent) break; // 已经走到下一个 step / job
    const m = l.match(/^\s*if:\s*(.*?)\s*$/);
    if (m) return m[1];
  }
  return null;
}

// 把 GitHub Actions 的 if 表达式当 JS 求值（本例是 `github.event_name == '...'`，合法 JS）。
// 返回 null 表示守卫缺失/表达式抛错 —— 调用方据此判红。
function guardAllows(expr, eventName) {
  if (!expr) return null;
  try {
    return !!vm.runInNewContext(`(${expr})`, { github: { event_name: eventName } });
  } catch (e) {
    return null;
  }
}

const syncStepGuard = stepGuard('auto-merge.yml', '落后 master 时自动同步分支');

// ─────────────────────────── 3. 静态断言（离线可跑，防历史回归） ───────────────────────────
// 只看代码，不看注释：这两个文件里恰好有一段注释在解释「为什么不要用 rest.pulls.enableAutoMerge」，
// 拿全文正则去查会把正确的注释判成违规（第一版就是这么误报的）。
const codeOnly = (text) =>
  text
    .split('\n')
    .filter((l) => !/^\s*(\/\/|#)/.test(l))
    .join('\n');

for (const f of FILES) {
  t(
    `static:${f} 无 rest.pulls.enableAutoMerge`,
    !/rest\.pulls\.enableAutoMerge/.test(codeOnly(texts[f])),
    'REST 没有 enable 动作（#396 根因），必须走 GraphQL',
  );
  t(
    `static:${f} 用 GraphQL enablePullRequestAutoMerge`,
    /enablePullRequestAutoMerge/.test(texts[f]),
    '回查断言依赖这个 mutation 名',
  );
}
t(
  'static:sync 的 $oid 声明为 GitObjectID!',
  !!syncBlock && /\$oid:\s*GitObjectID!/.test(syncBlock) && !/\$oid:\s*String/.test(syncBlock),
  '写成 String! 线上报 Type mismatch（#409，mock 测不出来所以这条必须静态断言）',
);

// ── master 前进触发（2026-10-23，修 #407 残留缺口）──
// 用一句日志文本当锚点，而不是块下标：加 step 会让下标静默指错（见上面 findBlock 的注释）。
const masterSyncBlock = findBlock('auto-merge.yml', '扫描 master 前进后落后的开放 PR');
t(
  'blocks:auto-merge 的 master 前进同步块',
  !!masterSyncBlock,
  masterSyncBlock ? '已定位' : '找不到含「扫描 master 前进后落后的开放 PR」的 script 块',
);
t(
  'static:auto-merge 监听 master push',
  /\n\s*push:\s*\n\s*branches:\s*\[\s*master\s*\]/.test(texts['auto-merge.yml']),
  '缺这个触发点：master 前进不产生 pull_request 事件，落后的 PR 永远等不到同步（#417 实测：BEHIND 后 #418/#419 合入仍纹丝不动）',
);
t(
  'static:master 同步块的 $oid 声明为 GitObjectID!',
  !!masterSyncBlock && /\$oid:\s*GitObjectID!/.test(masterSyncBlock) && !/\$oid:\s*String/.test(masterSyncBlock),
  '同一坑第二次：新块也要 GitObjectID!（#409）',
);
// 只看代码行不看注释：这两个块里的注释**正是在解释「为什么不要用」**，
// 全文正则会把它判成违规（本项目第三次踩这个坑，第一次是 rest.pulls.enableAutoMerge）。
const codeOnlyJs = (txt) =>
  txt
    .split('\n')
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');
t(
  'static:两个同步块都不用 pr.base.sha 当基准',
  !!syncBlock &&
    !!masterSyncBlock &&
    !/pr\.base\.sha/.test(codeOnlyJs(syncBlock)) &&
    !/pr\.base\.sha/.test(codeOnlyJs(masterSyncBlock)),
  'pr.base.sha 是 PR 记录里的 base，master 前进后不更新 —— 拿它比对会把「落后」判成「已同步」（#417 实测，落后 PR 被永远跳过）',
);
t(
  'static:两个同步块都不靠 mergeable_state 判落后',
  !!syncBlock &&
    !!masterSyncBlock &&
    !/mergeable_state/.test(codeOnlyJs(syncBlock)) &&
    !/mergeable_state/.test(codeOnlyJs(masterSyncBlock)),
  'mergeable_state 是异步缓存：master 刚前进时十几秒都是 unknown（实测 15 秒轮询仍 unknown），而「master 刚前进」正是本 job 的启动时刻 → 改用 compareCommits',
);

// ── 治本修复（2026-11-25 / PR #666）：workflow_run 重试点 + 错误分流 ──
// 同样只认代码锚点，加注释不能蒙混：这些断言是「死锁不回流」的第一道静态闸。
const wfText = texts['auto-merge.yml'];
t(
  'static:auto-merge 监听 quality-gate workflow_run 成功',
  /\n\s*workflow_run:\s*\n\s*workflows:\s*\[\s*quality-gate\s*\]\s*\n\s*types:\s*\[\s*completed\s*\]/.test(wfText),
  '缺这个触发点：CI 全绿后没有任何事件重新触发挂载（#666 死锁根因）',
);
for (const anchor of [
  ["github.event_name == 'pull_request'", 'pull_request 路径仍在（labeled/unlabeled 的 disable 依赖它）'],
  ["github.event_name == 'workflow_run'", 'workflow_run 路径存在'],
  ["github.event.workflow_run.conclusion == 'success'", '只在 quality-gate 成功时重试挂载'],
  ['github.event.workflow_run.head_repository.full_name == github.repository', 'workflow_run 路径挡住 fork PR'],
]) {
  t(`static:enable if 含 ${anchor[0]}`, wfText.includes(anchor[0]), anchor[1]);
}
t(
  'static:enable 脚本区分 unstable 与真失败',
  !!enableMerge &&
    /unstable status/i.test(enableMerge) &&
    /core\.setFailed/.test(enableMerge) &&
    /core\.notice/.test(enableMerge),
  '时序性 unstable → notice 不判红；其它错误 → setFailed（不倒退 #396）',
);
t(
  'static:enable 脚本兼容 workflow_run payload',
  !!enableMerge &&
    /payload\.workflow_run/.test(enableMerge) &&
    /pull_requests/.test(enableMerge) &&
    /payload\.pull_request/.test(enableMerge),
  'workflow_run 下 PR 号来自 workflow_run.pull_requests[]，不是 payload.pull_request.number',
);
// 补修 P1（2026-11-25 盲测）：同步 step 直接读 payload.pull_request.number，
// workflow_run 下该字段不存在 → TypeError → job failure →「CI 全绿」变成红 run（与 #396 冲突）。
// 必须靠 step 级 if 让它在 workflow_run 路径整个跳过；同步职责由 sync-behind-on-master job 覆盖。
t(
  'static:同步 step 有 pull_request 守卫（P1）',
  guardAllows(syncStepGuard, 'pull_request') === true && guardAllows(syncStepGuard, 'workflow_run') === false,
  `同步 step if=${syncStepGuard || '缺失'}；workflow_run 必须跳过（payload 无 pull_request）`,
);

// ── 2026-12-07（tester-768 盲测）：8 组保护前缀 × 2 份副本 = 16 处必须逐个承重 ──
// 病根：下面那条「两处 listChangedFiles 同值同步」的取窗起点是 `const PER_PAGE`，
// 而 `PROTECTED_PATH_PREFIXES` 数组在它**上面** ⇒ 前缀块根本没进比对窗口；
// 行为层 C5 又只跑 auto-merge.yml 那一份。结果：auto-pr.yml 侧除 'docs/' 外
// 每条前缀删掉都**全绿**（tester-768 实测删 'migrations/' / 'agents/' → 96/96 全绿）。
// #770 把前缀从 6 组扩到 8 组后，漂移面从 5 条变成 7 条，而新增的两条正是
// 'servers/deploy-console/'（发布控制台）与 'packages/mp-e2e/src/'（E2E 守卫）——
// 最该被守的两条恰好一条都没被守。
// 判据分两层，缺一不可：
//   ① 两份副本**逐元素相等**（连顺序一起比）—— 抓「单侧漂移」，即本次的真实缺陷形状；
//   ② 两份副本都**含全部预期前缀** —— 抓「两份同步删掉同一条」（此时①会绿，属 parity
//      的固有盲区 G2）。② 用硬编码清单是**有意的摩擦**：前缀清单是安全闸门本体，
//      改它就应该被迫同时改本清单，让这个动作显式化。
const prefixArrayOf = (txt) => {
  const m = txt && txt.match(/const PROTECTED_PATH_PREFIXES = \[([\s\S]*?)\];/);
  return m ? [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]) : null;
};
const amPrefixes = prefixArrayOf(texts['auto-merge.yml']);
const apPrefixes = prefixArrayOf(texts['auto-pr.yml']);
const EXPECTED_PREFIXES = [
  'docs/',
  'specs/',
  'scripts/',
  '.github/',
  'agents/',
  'migrations/',
  'servers/deploy-console/',
  'packages/mp-e2e/src/',
];
const prefixSame =
  !!amPrefixes &&
  !!apPrefixes &&
  amPrefixes.length === apPrefixes.length &&
  amPrefixes.every((v, i) => v === apPrefixes[i]);
t(
  'static:两处 PROTECTED_PATH_PREFIXES 逐元素同值（单侧漂移必红）',
  prefixSame,
  amPrefixes && apPrefixes
    ? prefixSame
      ? `两份逐元素一致（${amPrefixes.length} 组 × 2 份 = ${amPrefixes.length * 2} 处）`
      : `已漂移：auto-merge [${amPrefixes.join(', ')}] ≠ auto-pr [${apPrefixes.join(', ')}]`
    : '没抽到前缀数组 —— 锚点「const PROTECTED_PATH_PREFIXES = [」被改名或数组被删',
);
{
  const missing = [];
  for (const [file, arr] of [
    ['auto-merge.yml', amPrefixes],
    ['auto-pr.yml', apPrefixes],
  ]) {
    for (const pre of EXPECTED_PREFIXES) {
      if (!arr || !arr.includes(pre)) missing.push(`${file} 缺 '${pre}'`);
    }
  }
  t(
    'static:两份 PROTECTED_PATH_PREFIXES 均含全部 8 条（8×2=16 处，缺一必红）',
    missing.length === 0,
    missing.length === 0
      ? `16 处齐全（${EXPECTED_PREFIXES.length} 组 × 2 份）`
      : `缺 ${missing.length} 处：${missing.join('；')}` +
        `（两份同步删同一条时上面「逐元素同值」会绿 —— 本断言是 G2 的兜底；` +
        `确属有意增删前缀时请同步改 EXPECTED_PREFIXES，不要删断言）`,
  );
}

// ── 9455② 治本（2026-12-07）：两处 listChangedFiles 必须**同值同步** ──
// workflow 之间无法共享 JS 模块，只能留同值副本（auto-merge.yml:176 与 auto-pr.yml:79-80
// 的注释互相点名）。此前「只改一处」没有任何机器检查会发现：把 auto-pr 那份改回 10 页上限，
// 全量照样全绿 —— 而 auto-pr 在建 PR 的同一步就挂 auto-merge（#752 实测 +2 秒），
// 漏在那边，PR 已经被挂上，auto-merge.yml 再判也救不回来（已挂即幂等跳过）。
// 判据：抽出从 `const PER_PAGE` 到 helper 块尾 `};` 的整段（**必须含常量**：
// 只比 helper 正文会漏掉 PER_PAGE / MAX_PAGES —— 把上限从 200 改回 10 时正文一模一样，
// 断言照样绿，这个漏洞是变异测试自己抓出来的），去注释、去缩进后逐字比对。
// ⚠️ 本取窗**不含** `PROTECTED_PATH_PREFIXES`（它在 `const PER_PAGE` 上面）——
//    前缀清单的同值/完整性由**上一条**「两处 PROTECTED_PATH_PREFIXES 逐元素同值」
//    +「均含全部 8 条」两条静态断言负责（2026-12-07 tester-768 盲测补）。不要把那条删掉
//    来「简化」，删了就等于 auto-pr.yml 侧 7 条前缀重新裸奔。
// **比较代码不比注释**：注释各自解释上下文是好事，行为漂移才是病。
const helperOf = (txt) => {
  const m =
    txt &&
    txt.match(/const PER_PAGE = [\s\S]*?const listChangedFiles = async \(num\) => \{[\s\S]*?\n[ \t]*\};/);
  if (!m) return null;
  return codeOnlyJs(m[0])
    .split('\n')
    .map((l) => l.replace(/\s*\/\/.*$/, '').trim()) // 行尾注释不进比对
    .filter(Boolean)
    .join('\n');
};
const amHelper = helperOf(texts['auto-merge.yml']);
const apHelper = helperOf(texts['auto-pr.yml']);
t(
  'static:两处 listChangedFiles 同值同步（PER_PAGE/上限/文案）',
  !!amHelper && !!apHelper && amHelper === apHelper,
  amHelper && apHelper
    ? amHelper === apHelper
      ? '两份 helper 正文逐字一致'
      : `两处已漂移（auto-merge ${amHelper.length} 字符 / auto-pr ${apHelper.length} 字符）`
    : '没抽到 helper 正文 —— 锚点被改名或循环被删',
);
t(
  'static:两处都不再有 `page <= 10` 式的固定 10 页上限',
  !!amHelper && !!apHelper && !/page\s*<=\s*10\b/.test(amHelper + apHelper),
  '9455② 病根：10 页上限 × 100 = 1000 个文件，第 11 页起的受保护文件静默漏判',
);

// ── 762 盲测 M7b（2026-12-07）→ 第三轮复验重写为**语义级**（2026-12-07）──
// 上一版是「名字形状级」：要求「判定点接收的标识符」与「helper 返回值的落点」是**同一个名字**，
// 且两者之间不许出现任何加工。盲测第三轮实证它的代价（E1/E2/E3）：语义完全等价、
// 行为层 38 条全绿的写法被判红 ——
//     [...changed].filter(isProtectedFile)            → filters.length === 0 → 红
//     changed.slice().filter(isProtectedFile)         → 同上
//     const uniq = [...new Set(changed)]; uniq.filter(…) → v !== w → 红
// 代价不对称：CI 红而行为正确时，后来者最省事的动作是**删断言**，不是改用例 ——
// 那等于把「>1000 文件 PR 的受保护路径漏判」这个洞原样放回来。
//
// 所以判据换成**数据流语义级**：判定点接收的数组，只要可以由 `await listChangedFiles(…)`
// 的返回值经「不改变元素集合」的变换得到，就算通过；任何**有丢失**的加工一律红。
//   白名单（无损，允许任意组合，也允许经单次赋值的别名穿透）：
//     V · [...V] · V.slice()（无参）· [...new Set(V)] / Array.from(new Set(V)) · V.filter(Boolean)
//   黑名单（有损，一律红）：
//     V.slice(<参数>) · V.splice(…) · V.length = n · V = <别的表达式>
//     · 别名单次赋值后再做上面任一（N2 的 `const list = V; list.splice(1000)`）
// 白名单里没有一条会削弱判据：截断类写法一个都进不来（N1/N2/N4/N5/N5b 实测全红，见 mut 记录）。
// ⚠️ 仍然只认字面量 `filter(isProtectedFile)`：换成内联箭头（`filter(p => isProtectedFile(p))`）
//    就能把「第 N 个之后不过滤」藏进谓词里，这个口子不能开（N3 就是靠这条红的）。
const stripCode = (txt) =>
  codeOnlyJs(txt)
    .split('\n')
    .map((l) => l.replace(/\s*\/\/.*$/, '').trim()) // 行尾注释不进判据
    .filter(Boolean)
    .join('\n');
const normalizeExpr = (s) => String(s).trim().replace(/\s+/g, ' ');
const IDENT_ONLY = /^[A-Za-z_$][\w$]*$/;

// 无损变换递归判定：expr 能否由标识符 v 经白名单变换得到。
// aliasOf 提供「单次赋值的别名」穿透（uniq = [...new Set(changed)] → uniq 等价于 V）。
function derivesFrom(expr, v, aliasOf, seen = new Set()) {
  let e = normalizeExpr(expr);
  for (let guard = 0; guard < 40; guard += 1) {
    if (e === v) return true;
    if (IDENT_ONLY.test(e)) {
      if (!aliasOf.has(e) || seen.has(e)) return false; // 未知/成环
      seen.add(e);
      e = normalizeExpr(aliasOf.get(e));
      continue;
    }
    let m = e.match(/^\[\.\.\.(.+)\]$/); // [...X]
    if (m) { e = normalizeExpr(m[1]); continue; }
    m = e.match(/^new Set\((.+)\)$/); // new Set(X)
    if (m) { e = normalizeExpr(m[1]); continue; }
    m = e.match(/^Array\.from\(new Set\((.+)\)\)$/); // Array.from(new Set(X))
    if (m) { e = normalizeExpr(m[1]); continue; }
    m = e.match(/^(.+)\.slice\(\)$/); // X.slice() —— 只认**无参**拷贝
    if (m) { e = normalizeExpr(m[1]); continue; }
    m = e.match(/^(.+)\.filter\(Boolean\)$/); // X.filter(Boolean)
    if (m) { e = normalizeExpr(m[1]); continue; }
    return false; // 其余一律不认（含三元、slice(n)、任意函数调用）
  }
  return false;
}

// 从 `… .filter(isProtectedFile)` 的 `.` 位置往回切出**接收者表达式**。
// 需要括号配平：`[...changed]`、`(a ? b : c)`、`changed\n  .filter(…)` 都要切对，
// 否则「接收者」会被截成半个表达式，白名单判定就失去意义。
function receiverBefore(text, end) {
  let i = end;
  while (i > 0 && /\s/.test(text[i - 1])) i -= 1;
  const stop = i;
  let depth = 0;
  while (i > 0) {
    const ch = text[i - 1];
    if (ch === ')' || ch === ']' || ch === '}') { depth += 1; i -= 1; continue; }
    if (ch === '(' || ch === '[' || ch === '{') {
      if (depth === 0) break; // 开括号无待配对 → 表达式起点在其后
      depth -= 1; i -= 1; continue;
    }
    if (depth === 0) {
      if (/[;=,\n]/.test(ch)) break;
      if (/[\w$]/.test(ch)) {
        let j = i;
        while (j > 0 && /[\w$]/.test(text[j - 1])) j -= 1;
        if (['return', 'const', 'let', 'var', 'await', 'yield'].includes(text.slice(j, i))) break;
        i = j;
        continue;
      }
    }
    i -= 1;
  }
  return text.slice(i, stop).trim();
}

// 别名表：只收「单次赋值」的简单声明（`const x = EXPR;`），再赋值过的不当别名
// —— 这是保守方向：宁可判红让人来看，也不放行一条可能被中途改写的名字。
function buildAliases(code, v) {
  const aliasOf = new Map();
  const assignCount = new Map();
  for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])/g)) {
    assignCount.set(m[1], (assignCount.get(m[1]) || 0) + 1);
  }
  for (const [, name, expr] of code.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+);/g)) {
    if (name === v) continue;
    if ((assignCount.get(name) || 0) !== 1) continue; // 之后再赋值 → 名字不可信
    aliasOf.set(name, expr.trim());
  }
  return aliasOf;
}
// 有损加工扫描：对 V 及其**无损可达**的别名逐个查（别名就是 N2 的绕法）。
function lossyHits(region, v, aliasOf) {
  const names = new Set([v]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, expr] of aliasOf) {
      if (names.has(name)) continue;
      if (derivesFrom(expr, v, aliasOf)) { names.add(name); grew = true; }
    }
  }
  const hits = [];
  for (const name of names) {
    const id = `(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`;
    const probe = [
      [`${id}\\s*\\.\\s*length\\s*=(?!=)`, `${name}.length = n（原地截断）`],
      [`${id}\\s*\\.\\s*(?:splice|pop|shift|unshift|fill|copyWithin|reverse|sort)\\s*\\(`, `${name}.<原地改写>(…)`],
      [`${id}\\s*\\.\\s*slice\\s*\\(\\s*[^)\\s]`, `${name}.slice(<参数>)（截断式拷贝）`],
    ];
    // 「重新赋值」只对 V 查：别名在 buildAliases 里已要求**单次赋值**，
    // 它唯一那次赋值就是声明本身（把声明当重新赋值会误红 E1 的去重写法）。
    if (!aliasOf.has(name)) probe.push([`${id}\\s*=(?![=>])`, `${name} 被重新赋值`]);
    for (const [re, label] of probe) if (new RegExp(re).test(region)) hits.push(label);
  }
  return hits;
}

const decisionListOf = (txt) => {
  const code = stripCode(txt);
  const calls = [...code.matchAll(/([A-Za-z_$][\w$]*)\s*=\s*await\s+listChangedFiles\s*\(/g)];
  // 只认字面量谓词；不要求前面必须有标识符（这样 `[...V].filter(…)` 能被切出接收者，
  // 而不是像上一版那样因 `]` 不是标识符而直接记「判定点 0 处」）
  const filters = [...code.matchAll(/\.\s*filter\s*\(\s*isProtectedFile\s*\)/g)];
  return { code, calls, filters };
};
for (const f of FILES) {
  const { code, calls, filters } = decisionListOf(texts[f]);
  const v = calls.length === 1 ? calls[0][1] : null;
  const receivers = filters.map((m) => receiverBefore(code, m.index));
  const aliasOf = v ? buildAliases(code, v) : new Map();
  const region =
    v && filters.length
      ? code.slice(calls[0].index + calls[0][0].length, Math.max(...filters.map((m) => m.index)))
      : '';
  const lossy = v ? lossyHits(region, v, aliasOf) : [];
  const notDerived = v ? receivers.filter((r) => !derivesFrom(r, v, aliasOf)) : [];
  const ok = calls.length === 1 && filters.length >= 1 && notDerived.length === 0 && lossy.length === 0;
  t(
    `static:${f} 受保护判定用的列表由 listChangedFiles 无损得到`,
    ok,
    ok
      ? `判定点接收「${receivers.join('」「')}」，可由「${v}」经无损变换得到（或直传），无截断/原地改写`
      : '疑似截断/改写文件列表' +
        '（' +
        (calls.length !== 1
          ? `「await listChangedFiles(」的赋值点应恰好 1 处，实测 ${calls.length} 处`
          : filters.length === 0
            ? '判定点应为字面量「…filter(isProtectedFile)」，实测 0 处（换成内联箭头会把漏判藏进谓词）'
            : notDerived.length
              ? `判定点接收「${notDerived.join('」「')}」，无法由「${v}」经无损变换得到`
              : `取值点到判定点之间：${[...new Set(lossy)].join('、')}`) +
        '）。若属等价改写，请按入库须知**同步本断言**（白名单：V / [...V] / V.slice() / ' +
        '[...new Set(V)] / V.filter(Boolean)），不要删断言 —— 删掉等于把「>1000 文件 PR 的受保护路径漏判」放回来',
  );
}

// ── 762 第三轮复验（2026-12-07）· N4：helper **内部**同步截断 ──
// 盲测 N4 的手法：两份 helper 都改成 `return out.length > 1000 ? out.slice(0, 1000) : out;`
// —— 两份仍逐字一致（同值断言绿）、调用点也没加工（上面的来源断言绿），于是静态层**全绿**，
// 只靠行为层兜。这条补上静态层：helper 内只许 push 累加，不许对累积列表做有损加工。
const LOSSY_IN_HELPER =
  /(?:\.\s*length\s*=(?!=))|(?:\.\s*(?:splice|pop|shift|unshift|fill|copyWithin|reverse)\s*\()|(?:\.\s*slice\s*\(\s*[^)\s])/;
for (const [f, helper] of [
  ['auto-merge.yml', amHelper],
  ['auto-pr.yml', apHelper],
]) {
  const hit = helper ? helper.match(LOSSY_IN_HELPER) : null;
  t(
    `static:${f} listChangedFiles 内不得截断/原地改写累积列表`,
    !!helper && !hit,
    !helper
      ? '没抽到 helper 正文 —— 锚点被改名或循环被删'
      : hit
        ? `命中「${hit[0]}」：helper 内截断对调用点不可见（N4），行为层最深用例 3000 会红，但静态层必须独立拦住`
        : '只 push 累加；无 slice(n) / splice / length=',
  );
}

// ─────────────────────────── 4. mock 运行器 ───────────────────────────
function newSandbox({ github, core, context }) {
  const sandbox = {
    github,
    core: core || {},
    context,
    console: { log: () => {}, warn: () => {} },
    // 同步块里 `await new Promise(r => setTimeout(r, 3000))` 等的是 GitHub 异步计算，
    // 测试里立即兑现即可 —— 否则每次跑都要真等 3 秒。
    setTimeout: (fn) => {
      fn();
      return 0;
    },
  };
  vm.createContext(sandbox);
  return sandbox;
}

const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));

function exec(script, sandbox) {
  vm.runInContext(
    `(async () => {\n${script}\n})().catch((e) => { globalThis.__err = String((e && e.message) || e); })`,
    sandbox,
  );
}

// ── 4.1 挂自动合入（enable / auto-pr 共用一套 mock） ──
// 2026-11-25 扩展：兼容 workflow_run payload、unstable 时序错误、真失败、逃生口字段。
function runEnable(
  script,
  {
    recognize = true,
    presetAutoMerge = null,
    state = 'OPEN',
    event = 'pull_request', // 'pull_request' | 'workflow_run'
    conclusion = 'success', // workflow_run.conclusion
    workflowPRs = [999], // workflow_run.pull_requests[].number
    draft = false,
    labels = [],
    headRefName = 'chore/999-x',
    unstableTimes = 0, // 前 N 次 mutation 抛「unstable status」；超过后成功
    mutationError = null, // mutation 抛的非时序错误（真失败）
    // 档 3（2026-11-30）路径收窄用到的 PR 改动文件列表。
    // 默认给**非受保护路径**：既有用例的原语义是「该挂上就挂上」，默认值不能把它们
    // 变成「命中受保护路径 → 直接 return」。要测受保护路径传 ['docs/x.md', ...]。
    changedFiles = ['src/app.ts', 'src/util.ts'],
    // G1（2026-12-07）：模拟「重命名」条目 —— key=新路径(filename)，value=源路径(previous_filename)。
    // git mv 场景：filename 落在非保护目录、previous_filename 仍是保护路径（真实 REST 元素形如
    // { filename:<新>, previous_filename:<源>, status:'renamed' }）。默认空 = 普通改动，无此字段。
    previousFilenames = {},
    listFilesError = null, // 显式注入 listFiles 读失败；两个 workflow 对此处置**相反**：auto-merge 判红（见下方 C4），auto-pr 只 warning 不挂
    // 9455② C9 用：替身**每页都返回满页**（页码无限增长也永远 100 条）→ 模拟「API 异常，
    // 永远看不到空页」。真 API 不可能这样（越界页返回空数组），所以这是**异常注入**，
    // 不是新语义：默认 false 时替身仍按 per_page/page 真切片，既有用例一个都不受影响。
    listFilesAlwaysFull = false,
    // 762 盲测 F1（2026-12-07）：替身返回 `{ data: null }`（异常形态）。
    // 旧终止条件 `if (!data || data.length < PER_PAGE) return out;` 把「假值」与「页到底」
    // 合流 → 折成空列表 → 无受保护路径 → **静默放行自动合入**（AM10 / AP8 实测）。
    // 真 octokit 不会返回 null，所以这是**异常注入**；但按判据「不得静默放行」必须判失败。
    listFilesNullData = false,
    // 762 第三轮复验 ③（2026-12-07）：只在**指定页**返回 `{ data: null }`。
    // 为什么单列：C13/C12b 只注入第 1 页，于是把判据退化成
    // `if (page === 1 && !Array.isArray(data))`（盲测 R4b）时仓内 87/87 全绿 ——
    // 「只守第 1 页」这条退化没有任何用例能抓。注入到第 3 页后，页号也被断言钉住。
    listFilesNullDataPage = 0,
  } = {},
) {
  const st = {
    autoMerge: presetAutoMerge,
    mutations: [],
    attempts: 0,
    failed: [],
    warnings: [],
    notices: [],
    logs: [],
    fileListCalls: [], // 记下 per_page/page，分页行为可被断言
    // 2026-12-07 补：记下 pulls.create 的**实参**（整对象），
    // 让「建单必须默认 draft」可被断言（此前替身不记参数，draft: true 被删也全绿）。
    // 沿用 fileListCalls 的既有风格：st 上开一个数组，替身里 push。
    createCalls: [],
  };
  const pr = {
    id: 'PR_node_1',
    state,
    isDraft: draft,
    headRefName,
    labels: { nodes: labels.map((n) => ({ name: n })) },
    get autoMergeRequest() {
      return st.autoMerge;
    },
  };
  const github = {
    graphql: async (q, vars) => {
      if (q.includes('mutation')) {
        st.mutations.push(vars);
        st.attempts += 1;
        if (mutationError) throw mutationError;
        if (st.attempts <= unstableTimes) throw new Error('Pull request is in unstable status');
        // 负向场景：mutation 名被改错 → 后端不认 → 状态不变（模拟「静默不生效」）
        if (recognize && q.includes('enablePullRequestAutoMerge')) {
          st.autoMerge = { enabledAt: '2026-10-23T00:00:00Z', mergeMethod: vars.m || 'MERGE' };
        }
        return { enablePullRequestAutoMerge: { pullRequest: { number: 1001 } } };
      }
      return { repository: { pullRequest: pr } };
    },
    rest: {
      pulls: {
        list: async () => ({ data: [] }),
        create: async (args) => {
          st.createCalls.push(args); // 见 st.createCalls 注释：记实参供 draft 断言
          return {
            data: { number: 1001, id: 1, node_id: 'PR_node_1', html_url: 'https://example/1001' },
          };
        },
        // 档 3（2026-11-30）新增：auto-merge.yml 的 listChangedFiles() 与 auto-pr.yml
        // 里的同值副本都调 rest.pulls.listFiles。本 harness 原来没有这一块 ——
        // 于是 12 个 behave 用例集体红成 `github.rest.pulls.listFiles is not a function`
        // （是**替身缺一块**，不是断言写错，所以补 mock 而不是改断言）。
        //
        // 必须**真按 per_page/page 切片**，不能恒返回同一页：两个调用点都是
        //   for (page = 1; page <= 10; page += 1) { ...; if (data.length < 100) break; }
        // 的循环。恒返回同一页会让 data.length 永远 === 100 → 循环跑满 10 次（多问 9 次
        // API），眼下只是浪费；但这种替身一旦被别处「按页读到空为止」的写法复用，就是死循环。
        // 按真 API 语义切片（第 n 页 = [ (n-1)*per_page, n*per_page )），调用方的
        // 终止条件才有意义。
        listFiles: async ({ per_page = 30, page = 1 } = {}) => {
          st.fileListCalls.push({ per_page, page });
          if (listFilesError) throw listFilesError;
          // 762 F1：`data=null` —— 必须抛成失败，不得折成空列表（见 runEnable 里的选项注释）。
          if (listFilesNullData) return { data: null };
          // 762 第三轮复验 ③：只在第 N 页注入 null（钉住「只守第 1 页」的退化）。
          if (listFilesNullDataPage && page === listFilesNullDataPage) return { data: null };
          // 9455② C9：异常注入 —— 永远返回满页（含页码越界），模拟「API 异常，
          // 永远看不到不满页」。真 API 行为是越界页返回空数组，故这是**仅在用例里
          // 显式打开**的故障模式；默认关闭时下面的真切片逻辑不变。
          if (listFilesAlwaysFull) {
            return {
              data: Array.from({ length: per_page }, (_, i) => ({ filename: `src/anomaly/p${page}-${i}.ts` })),
            };
          }
          const from = (page - 1) * per_page;
          const slice = changedFiles.slice(from, from + per_page);
          // G1：重命名条目带 previous_filename（源路径）；普通改动不带 —— 与真 REST 一致。
          return {
            data: slice.map((filename) => {
              const prev = previousFilenames[filename];
              return prev ? { filename, previous_filename: prev } : { filename };
            }),
          };
        },
      },
      repos: { compareCommits: async () => ({ data: { commits: [{ commit: { message: 'test commit' } }] } }) },
      issues: { get: async () => ({ data: { state: 'open', pull_request: undefined } }) },
    },
  };
  const payload =
    event === 'workflow_run'
      ? {
          workflow_run: {
            conclusion,
            head_repository: { full_name: 'web5/web_system' },
            head_branch: headRefName,
            pull_requests: workflowPRs.map((n) => ({ number: n })),
          },
        }
      : { pull_request: { number: 999 } };
  const context = {
    repo: { owner: 'web5', repo: 'web_system' },
    payload,
    ref: 'refs/heads/chore/999-x', // 不含 issue 编号，避免 Closes 分支影响断言
  };
  const sandbox = newSandbox({
    github,
    context,
    core: {
      setFailed: (m) => st.failed.push(m),
      warning: (m) => st.warnings.push(m),
      notice: (m) => {
        st.notices.push(m);
        st.logs.push(m);
      },
      info: () => {},
    },
  });
  sandbox.console = { log: (m) => st.logs.push(String(m)), warn: () => {} };
  exec(script, sandbox);
  return st;
}

// ── 4.2 落后同步（compareCommits 判据 + graphql 写） ──
// compare: compareCommits 返回的 status —— behind/identical = head 已含 tip；diverged/ahead = 落后
function runSync(
  script,
  {
    compare = 'diverged',
    baseTip = 'tip999',
    graphqlFails = false,
    event = 'pull_request', // 'pull_request' | 'workflow_run'（P1：验证守卫是否让 step 跳过）
    guard = null, // 该 step 的 if 表达式；null = 无守卫（补丁前状态）
  } = {},
) {
  const st = { mutations: [], notices: [], warnings: [], failed: [], logs: [], executed: false };
  const github = {
    rest: {
      pulls: {
        get: async () => ({
          // 故意让 pr.base.sha 与「当前 tip」不同：用 pr.base.sha 当基准的写法会把
          // diverged 误判成已同步（#417 实测的真 bug，见下方静态断言）
          data: { node_id: 'PR_node_407', head: { sha: 'head111' }, base: { ref: 'master', sha: 'stale-base' } },
        }),
      },
      repos: {
        getBranch: async () => ({ data: { commit: { sha: baseTip } } }),
        compareCommits: async () => ({ data: { status: compare, behind_by: 1 } }),
      },
    },
    graphql: async (q, vars) => {
      if (!q.includes('updatePullRequestBranch')) {
        throw new Error("Field 'updateBranch' doesn't exist on type 'Mutation'");
      }
      if (graphqlFails) throw new Error('boom');
      st.mutations.push(vars);
      return { updatePullRequestBranch: { pullRequest: { number: 407 } } };
    },
  };
  // workflow_run 下 payload 没有 pull_request —— 这正是 P1 崩溃的触发条件。
  const context = {
    repo: { owner: 'web5', repo: 'web_system' },
    payload:
      event === 'workflow_run'
        ? { workflow_run: { conclusion: 'success', pull_requests: [{ number: 407 }] } }
        : { pull_request: { number: 407 } },
  };
  const sandbox = newSandbox({
    github,
    context,
    core: {
      notice: (m) => st.notices.push(m),
      warning: (m) => st.warnings.push(m),
      setFailed: (m) => st.failed.push(m),
      info: () => {},
    },
  });
  sandbox.console = { log: (m) => st.logs.push(String(m)), warn: () => {} };
  // 模拟 GitHub Actions 的 step 级 if：不满足就整个 step 不执行（脚本一行都不跑）。
  if (guard !== null && guardAllows(guard, event) === false) return st;
  st.executed = true;
  exec(script, sandbox);
  // exec 的 async 拒绝在微任务里才写 __err，用 getter 延迟到断言时（tick 之后）再读。
  Object.defineProperty(st, 'crashed', { get: () => sandbox.__err || null });
  return st;
}

// ── 4.3 master 前进后批量同步（push 事件，无 pull_request 上下文） ──
// prs: [{ number, draft?, fork?, compare?, parents? }]
function runMasterSync(script, prs, { after = null, graphqlFails = false } = {}) {
  const st = { mutations: [], notices: [], warnings: [], failed: [], logs: [], branchReads: 0 };
  const byNumber = {};
  for (const p of prs) byNumber[p.number] = p;
  const github = {
    rest: {
      pulls: {
        list: async () => ({
          data: prs.map((p) => ({
            number: p.number,
            draft: !!p.draft,
            head: { repo: { full_name: p.fork ? 'someone/else' : 'web5/web_system' } },
          })),
        }),
        get: async ({ pull_number }) => ({
          data: {
            number: pull_number,
            node_id: `PR_${pull_number}`,
            head: { sha: `head${pull_number}` },
            base: { ref: 'master', sha: 'stale-base' },
          },
        }),
      },
      repos: {
        // push 事件带了 payload.after 时**不该**再问 API —— 调了就抛，让用例当场红
        getBranch: async () => {
          st.branchReads += 1;
          if (after) throw new Error('有 payload.after 时不该调用 getBranch');
          return { data: { commit: { sha: 'tip999' } } };
        },
        compareCommits: async ({ base }) => {
          const num = Number(String(base).replace('head', ''));
          const p = byNumber[num] || {};
          return { data: { status: p.compare || 'diverged', behind_by: 1 } };
        },
      },
    },
    graphql: async (q, vars) => {
      if (!q.includes('updatePullRequestBranch')) {
        throw new Error("Field 'updateBranch' doesn't exist on type 'Mutation'");
      }
      if (graphqlFails) throw new Error('boom');
      st.mutations.push(vars);
      return { updatePullRequestBranch: { pullRequest: { number: 0 } } };
    },
  };
  // push 事件：payload 里没有 pull_request —— 脚本如果误读 context.payload.pull_request 会当场挂
  const context = { repo: { owner: 'web5', repo: 'web_system' }, payload: after ? { after } : {} };
  const sandbox = newSandbox({
    github,
    context,
    core: {
      notice: (m) => st.notices.push(m),
      warning: (m) => st.warnings.push(m),
      setFailed: (m) => st.failed.push(m),
      info: () => {},
    },
  });
  sandbox.console = { log: (m) => st.logs.push(String(m)), warn: () => {} };
  exec(script, sandbox);
  return st;
}

// ─────────────────────────── 5. 行为用例 ───────────────────────────
// 分页次数一律用**实测 per_page** 自洽推算（C1 的 c1Per 口径 · 台账 9456）：
//   calls = floor(N / per_page) + 1
// 与 C1 的 ceil 只在「N 恰为 per 整数倍」时不同：那时必须多问一页
//（末页正好满 → 只有下一页的**空数组**能证明已经到底）。写死 per_page 会让
//「per_page 改 50/30 且终止条件同步改」这种行为完全正确的实现被误红。
// 定义在模块作用域而不是 if 块内：auto-merge 的 C6–C8 与 auto-pr 的 C11 都要用。
const perOf = (calls) => (calls[0] && calls[0].per_page) || -1;
const expectCalls = (calls, n) => {
  const per = perOf(calls);
  return per > 0 ? Math.floor(n / per) + 1 : -1;
};

(async () => {
  if (enableMerge) {
    // 1. 首次：真的挂上
    let s = runEnable(enableMerge);
    await tick();
    t(
      'behave:首次挂载成功',
      s.mutations.length === 1 && s.failed.length === 0 && s.logs.join(' ').includes('已启用自动合入'),
      `mutation=${s.mutations.length} setFailed=${s.failed.length}`,
    );

    // 2. 已挂：幂等跳过，不发 mutation
    s = runEnable(enableMerge, { presetAutoMerge: { enabledAt: 'x', mergeMethod: 'MERGE' } });
    await tick();
    t(
      'behave:已挂则幂等跳过',
      s.mutations.length === 0 && s.failed.length === 0 && s.logs.join(' ').includes('幂等跳过'),
      `mutation=${s.mutations.length}`,
    );

    // 3. 已合并/已关闭：不发 mutation，不报错
    s = runEnable(enableMerge, { state: 'MERGED' });
    await tick();
    t(
      'behave:非 OPEN 不挂',
      s.mutations.length === 0 && s.failed.length === 0 && s.logs.join(' ').includes('无需挂自动合入'),
      `state=MERGED mutation=${s.mutations.length}`,
    );

    // 4. 负向：mutation 名改错 → 必须判红（这是 #396 的回归判据）
    s = runEnable(enableMerge.replace(/enablePullRequestAutoMerge/g, 'enableAutoMerge'));
    await tick();
    t(
      'behave:负向-mutation 名错必须判红',
      s.failed.length > 0,
      s.failed[0] ? s.failed[0].slice(0, 90) : 'setFailed 未被调用 —— 又静默了',
    );

    // ── B1..B9：2026-11-25 自指死锁治本（workflow_run 重试点 + 错误分流）──

    // B1: workflow_run payload —— PR 号来自 workflow_run.pull_requests[]
    s = runEnable(enableMerge, { event: 'workflow_run' });
    await tick();
    t(
      'behave:B1 workflow_run 取 PR 号并挂上',
      s.mutations.length === 1 && s.failed.length === 0 && s.logs.join(' ').includes('已启用自动合入'),
      `event=workflow_run mutation=${s.mutations.length} setFailed=${s.failed.length}`,
    );

    // B2: workflow_run 非 success —— 不挂、不红
    s = runEnable(enableMerge, { event: 'workflow_run', conclusion: 'failure' });
    await tick();
    t(
      'behave:B2 workflow_run 非 success 跳过',
      s.mutations.length === 0 && s.failed.length === 0,
      `mutation=${s.mutations.length} setFailed=${s.failed.length}`,
    );

    // B3: workflow_run 关联 PR 带 no-automerge —— 不重新挂（逃生口不能被重试点绕过）
    s = runEnable(enableMerge, { event: 'workflow_run', labels: ['no-automerge'] });
    await tick();
    t(
      'behave:B3 workflow_run 尊重 no-automerge 标签',
      s.mutations.length === 0 && s.failed.length === 0 && s.logs.join(' ').includes('no-automerge'),
      `mutation=${s.mutations.length} setFailed=${s.failed.length}`,
    );

    // B4: workflow_run 关联 PR 是 draft —— 跳过
    s = runEnable(enableMerge, { event: 'workflow_run', draft: true });
    await tick();
    t(
      'behave:B4 workflow_run 尊重 draft',
      s.mutations.length === 0 && s.failed.length === 0,
      `mutation=${s.mutations.length}`,
    );

    // B5: workflow_run 关联 PR 已挂 —— 幂等
    s = runEnable(enableMerge, {
      event: 'workflow_run',
      presetAutoMerge: { enabledAt: 'x', mergeMethod: 'MERGE' },
    });
    await tick();
    t(
      'behave:B5 workflow_run 已挂则幂等跳过',
      s.mutations.length === 0 && s.failed.length === 0 && s.logs.join(' ').includes('幂等跳过'),
      `mutation=${s.mutations.length}`,
    );

    // B6: 时序性 unstable 首次被拒、重试成功 —— 必须挂上且不判红（死锁可恢复）
    s = runEnable(enableMerge, { unstableTimes: 2 });
    await tick();
    t(
      'behave:B6 unstable 可恢复（重试后挂上、不判红）',
      s.attempts === 3 && s.autoMerge && s.failed.length === 0 && s.logs.join(' ').includes('已启用自动合入'),
      `attempts=${s.attempts} setFailed=${s.failed.length} enabled=${!!s.autoMerge}`,
    );

    // B7: 持续 unstable —— 不判红、留 notice（不制造 failed check 自锁，等下一次事件）
    s = runEnable(enableMerge, { unstableTimes: 999 });
    await tick();
    t(
      'behave:B7 持续 unstable 不判红（等下一次事件）',
      s.failed.length === 0 && s.notices.length === 1 && s.notices[0].includes('unstable'),
      `setFailed=${s.failed.length} notices=${s.notices.length}`,
    );

    // B8: 真失败（权限/配置类，非 unstable）—— 必须判红（不倒退 #396）
    s = runEnable(enableMerge, { mutationError: new Error('Resource not accessible by integration') });
    await tick();
    t(
      'behave:B8 真失败必须判红',
      s.failed.length > 0 && s.failed[0].includes('Resource not accessible'),
      s.failed[0] ? s.failed[0].slice(0, 90) : 'setFailed 未被调用 —— #396 静默不合重现',
    );

    // B9: workflow_run 重试路径上 mutation 名改错 —— 同样必须判红
    s = runEnable(enableMerge.replace(/enablePullRequestAutoMerge/g, 'enableAutoMerge'), {
      event: 'workflow_run',
    });
    await tick();
    t(
      'behave:B9 workflow_run 路径负向也判红',
      s.failed.length > 0,
      s.failed[0] ? s.failed[0].slice(0, 90) : 'setFailed 未被调用',
    );

    // ── 补修 P2（2026-11-25 盲测）：多错误拼接串不得吞真失败 ──
    // 反例：一次 mutation 返回多条错误，一条 unstable + 一条真权限失败。
    // 补丁前 errText 把所有错误拼成一个串，isUnstable 对整串 test → 命中 → notice + return，
    // 真失败被静默吞掉（#396 禁止的静默不合）。补丁后必须逐条判定：有一条真失败就判红。
    const mixedErr = Object.assign(new Error('Pull request is in unstable status'), {
      errors: [
        { message: 'Pull request is in unstable status' },
        { message: 'Resource not accessible by integration' },
      ],
    });
    s = runEnable(enableMerge, { mutationError: mixedErr });
    await tick();
    t(
      'behave:B10 混合错误（unstable+真失败）必须判红',
      s.failed.length > 0 && s.failed[0].includes('Resource not accessible') && s.notices.length === 0,
      `setFailed=${s.failed.length} notices=${s.notices.length}（notice 吞掉真失败 = #396 静默不合重现）`,
    );

    // B11（防过度修正的对照）：多条错误全是 unstable，仍按「时序」走 notice 不判红。
    const allUnstableErr = Object.assign(new Error('Pull request is in unstable status'), {
      errors: [
        { message: 'Pull request is in unstable status' },
        { message: 'still in unstable status' },
      ],
    });
    s = runEnable(enableMerge, { mutationError: allUnstableErr });
    await tick();
    t(
      'behave:B11 多条错误全 unstable 仍按时序处理',
      s.failed.length === 0 && s.notices.length === 1 && s.notices[0].includes('unstable'),
      `setFailed=${s.failed.length} notices=${s.notices.length}`,
    );

    // ── 9438 常驻回归用例（2026-12-01）──
    // 补 #759 遗留的两处回归网空洞。档 3「受保护路径 → 不挂自动合入」此前
    // **没有任何常驻断言**：既有 behave 用例的 changedFiles 全走 runEnable 的默认值
    // ['src/app.ts','src/util.ts']（非受保护路径），于是「判据被删掉」与「判据生效」
    // 在输出上长得完全一样 —— 摘掉 isProtectedFile 调用，57 项照样全绿。
    // 下面三条把它钉住：分页（第 3 页才出现受保护文件）+ 根级 *.md 正向 + 收窄反证。

    // C1 · 分页：受保护文件只在**第 3 页**出现 → 判据必须扫完所有页，仍然拒挂。
    // 一条用例同时锁三件事，因为只锁其中一件都会漏：
    //   ① 判据若只读第 1 页 → 看不到 docs/ → 会挂上（autoMerge 非 null，红）；
    //   ② mock 若恒返回整表 / 同一页 → data.length 永远 ≥ per_page → 循环跑满 10 次，
    //      受保护文件虽然也能被看到，但**分页切片语义已经坏了**（真 API 不会这样）；
    //   ③ 翻页上限若被悄悄改小（`page <= 10` → `<= 2`，覆盖能力 1000 → 200 文件）→
    //      只翻 2 页到不了第 251 个 → 看不到受保护文件 → 红。
    // fixture 用 251 而非 101 正是为了 ③：101 只覆盖 2 页，上限调到 2 依然全绿、锁不住；
    // 251 必须翻到第 3 页，上限一旦缩到 2 页立刻暴露（产品侧上限是 10 页×100 = 1000 文件，
    // 大 PR 里第 11 页起的受保护文件判不出来，这条用例是唯一能提前发现上限被调小的地方）。
    // 调用次数**不写死 3**（2026-12-01 二次修订 · 盲测 G5）：调用点的 per_page 与终止条件
    // 是一对魔数（`per_page: 100` / `data.length < 100`），把其中一次的 100 抬成契约，
    // 会让「per_page 改 50/30 且终止条件同步改」这种**行为完全正确**的实现被误红。
    // 改成与 per_page 自洽的公式：251 个文件按 per 分页，正确实现必然正好 ceil(251/per) 次。
    //   per=100 → 期望 3 次（原锁保留：mock 恒返回整表是 10 次 → 仍红）
    //   per=50  → 期望 6 次；per=30 → 期望 9 次（终止条件同步改 → 绿，不再误判）
    //   只取第 1 页 → 1 次 ≠ ceil → 红（「只翻一页」的退化仍被抓）
    s = runEnable(enableMerge, {
      changedFiles: [
        // 第 1–250 个是非受保护文件（per_page=100 时铺满第 1、2 页），
        // 第 251 个受保护文件落在第 3 页的最后一个。
        ...Array.from({ length: 250 }, (_, i) => `src/f${i}.ts`),
        'docs/page3-protected.md', // 第 251 个，落在第 3 页
      ],
    });
    await tick();
    const c1Calls = s.fileListCalls;
    // c1Per 必须取自实测（c1Calls[0].per_page）—— 换成常量 100 就静默退回「写死分页」的旧锁（见台账 9456）
    const c1Per = c1Calls[0] && c1Calls[0].per_page;
    const c1Expect = c1Per ? Math.ceil(251 / c1Per) : -1;
    t(
      'behave:C1 受保护文件在第 3 页仍拒挂（分页）',
      s.mutations.length === 0 &&
        s.failed.length === 0 &&
        s.autoMerge === null &&
        c1Calls.length === c1Expect &&
        c1Calls.every((c, i) => c.page === i + 1 && c.per_page === c1Per) &&
        s.notices.length === 1 &&
        s.notices[0].includes('受保护路径'),
      `mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} ` +
        `listFiles=${c1Calls.map((c) => `p${c.page}/${c.per_page}`).join(',') || '无'} ` +
        `（实际 ${c1Calls.length} 次；应 ceil(251/per_page)=${c1Expect} 次）`,
    );

    // C2 · 档 3 正向：根级 README.md（不含 '/'、以 .md 结尾）→ 判为受保护 → 必须拒挂。
    // 这是「根级 *.md」这条结构性判据的正向证据。不能用前缀实现（PROTECTED_PATH_PREFIXES
    // 只做 startsWith，加 '.md' 是空集、加 'README' 会误伤 'READMEx/'），
    // 所以它必须单独有用例，否则判据退化成只剩前缀匹配也没人发现。
    s = runEnable(enableMerge, { changedFiles: ['README.md'] });
    await tick();
    t(
      'behave:C2 根级 README.md 判为受保护必须拒挂',
      s.mutations.length === 0 &&
        s.failed.length === 0 &&
        s.autoMerge === null &&
        s.notices.length === 1 &&
        s.notices[0].includes('受保护路径'),
      `mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} notices=${s.notices.length}`,
    );

    // C2b · 根级 md **大小写**绕过（2026-12-01 二次修订 · 盲测 G1）：
    // 判据是 `/\.md$/i`，auto-merge.yml 的注释明确承诺「不区分大小写，避免留一个靠改大小写
    // 就能绕过的口子」，但此前没有任何用例喂过 `.MD` —— 把 `/i` 去掉，全量照样全绿。
    // 后果很实：PR 里放一个根级 `AGENTS.MD`（Windows 大小写不敏感、git 也收得下）即绕过档 3。
    s = runEnable(enableMerge, { changedFiles: ['README.MD'] });
    await tick();
    t(
      'behave:C2b 根级 README.MD（大写）同样受保护',
      s.mutations.length === 0 &&
        s.failed.length === 0 &&
        s.autoMerge === null &&
        s.notices.length === 1 &&
        s.notices[0].includes('受保护路径'),
      `mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} notices=${s.notices.length}` +
        `（去掉 /i 时此用例必红）`,
    );

    // C3 · 档 3 收窄的**反证**：含 '/' 且不在 ['docs/','specs/','scripts/','.github/',
    // 'agents/','migrations/'] 任一前缀下的正常代码路径 → **不受保护，必须放行**。
    // 这条是「收窄」本身的证据：谁把判定改回「任何 .md 都拦」
    // （例如 isProtectedFile 末尾写成 /\.md$/i.test(path) 而不先判 !includes('/')），
    // 它必须立刻变红 —— 那等于把 docs/ 之外的所有 md 也拦了，档 3 无限扩张。
    // 2026-12-01 二次修订（盲测 G2）：扩成 3 个文件，其中两个把受保护前缀放在路径**中间**。
    // 判据是**前缀匹配，不是 substring**（auto-merge.yml 注释明写），但此前没测过中间态：
    // `startsWith` → `includes` 后全量仍全绿，而后果是 `src/docs/guide.md`、`mydocs/x.md`
    // 这类普通路径被误拦 → 该 PR 永远挂不上自动合并（不误合，但静默卡死流程）。
    s = runEnable(enableMerge, {
      changedFiles: ['src/README.md', 'src/docs/guide.md', 'mydocs/x.md'],
    });
    await tick();
    t(
      'behave:C3 深层路径不受保护必须放行（收窄反证）',
      s.mutations.length === 1 && !!s.autoMerge && s.failed.length === 0,
      `mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'}` +
        `（改回「任何 .md 都拦」或 startsWith→includes 时此用例必红）`,
    );

    // C4 · 读改动文件失败**不得静默放行**（2026-12-01 二次修订 · 盲测 G3）。
    // auto-merge.yml 明写「读失败不吞，抛给外层 setFailed：宁可误红，也不静默放行 ——
    // 放行等于给受保护路径开了自动合并的口子」。但此前没有任何断言覆盖它：
    // 把 `await listChangedFiles(num)` 包成 try/catch 静默成空数组后，全量仍全绿 ——
    // 而那就是 #750/#752 同型事故的形状（受保护 PR 被自动挂上 MERGE）。
    // 这里用的是 helper 里早就存在的 `listFilesError` 钩子（此前是空钩子）。
    s = runEnable(enableMerge, {
      changedFiles: ['src/app.ts'],
      listFilesError: new Error('API rate limited'),
    });
    await tick();
    t(
      'behave:C4 读改动文件失败必须判红（不静默放行）',
      s.failed.length === 1 && s.mutations.length === 0 && s.autoMerge === null,
      `setFailed=${s.failed.length} mutation=${s.mutations.length} ` +
        `autoMerge=${s.autoMerge ? '已挂' : 'null'}（失败被吞成空列表时必红）`,
    );

    // C5 · 6 个受保护前缀**逐个**承重（2026-12-01 二次修订 · 盲测 G4）。
    // 此前只有 `docs/` 被 C1 顺带承重：删掉 'migrations/'（#759 刚扩的那一面）全量仍全绿，
    // 'specs/' 'scripts/' '.github/' 'agents/' 在脚本里连路径都没出现过 —— 删哪条都没人察觉。
    // 参数化一条，让每个前缀都有独立的拒挂证据。
    // 2026-12-07 新增的两组（'servers/deploy-console/'、'packages/mp-e2e/src/'）**不进本循环**：
    // 下面 C23/C24 用真实事故路径、且同时钉住两个 workflow，覆盖面严格强于本循环的 probe.txt，
    // 再往这里加一遍只是重复计数（不凑数）。
    for (const pre of ['docs/', 'specs/', 'scripts/', '.github/', 'agents/', 'migrations/']) {
      s = runEnable(enableMerge, { changedFiles: [`${pre}probe.txt`] });
      await tick();
      t(
        `behave:C5 前缀 ${pre} 必须受保护（拒挂）`,
        s.mutations.length === 0 && s.autoMerge === null && s.notices.length === 1,
        `pre=${pre} mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} ` +
          `notices=${s.notices.length}`,
      );
    }

    // ── C23/C24 · 2026-12-07 扩档 3：**发布闸门自身**的路径必须拒挂（实证 PR #761）──
    // 为什么要常驻：本仓 100/100 已合 PR 零 review，其中 66 个业务 PR 也 66/66 零 review ——
    // 唯一挡得住「无人点击就进 master」的就是这份前缀清单。而 PR #761（发布前校验
    // 「commitId 是 origin/master 祖先」）改的正是 servers/deploy-console/ 下的
    // pull.executor.ts / ancestor-guard.ts，当时**不在**清单里 → 被自动合入、零 review。
    // 闸门本身被闸门自己放过去，这就是要堵的口子；所以这里用的是**真实事故路径**，
    // 不是再拿 probe.txt 走一遍前缀匹配（那只能证明字符串 startsWith 有效）。
    // 参数化：两条路径各跑一遍，且每条在**同一次断言**里同时钉住 auto-merge.yml 与 auto-pr.yml
    // 两侧 —— auto-pr 在建 PR 的同一步就挂 auto-merge（见 C11 上方注释，#752 实测 +2 秒），
    // 只钉一侧等于只堵一半。
    for (const [label, realPath] of [
      ['发布控制台 #761', 'servers/deploy-console/src/pipeline/steps/pull.executor.ts'],
      ['小程序 E2E 守卫', 'packages/mp-e2e/src/version-guard.js'],
    ]) {
      const am = runEnable(enableMerge, { changedFiles: [realPath] });
      const ap = runEnable(prBlock, { changedFiles: [realPath] });
      await tick();
      t(
        `behave:C23/C24 ${label}路径必须拒挂（双 workflow）`,
        am.mutations.length === 0 &&
          am.autoMerge === null &&
          am.notices.length === 1 &&
          ap.mutations.length === 0 &&
          ap.autoMerge === null &&
          ap.logs.join(' ').includes('命中受保护路径'),
        `path=${realPath} ｜ auto-merge: mutation=${am.mutations.length} ` +
          `autoMerge=${am.autoMerge ? '已挂' : 'null'} notices=${am.notices.length} ｜ ` +
          `auto-pr: mutation=${ap.mutations.length} autoMerge=${ap.autoMerge ? '已挂' : 'null'}` +
          `（删掉对应前缀时此用例必红 —— 见产物里的变异 M1/M2）`,
      );
    }

    // C25 · 反证（防**过度拦截**，2026-12-07）：前缀不能扩成整个 'servers/' 或整个 'packages/'。
    // 本仓日常迭代的主体就在 apps/ / servers/ / packages/ 三处（servers 下 11 个业务服务、
    // packages 下 types / ui / shared…）。若有人图省事把清单写成 'servers/' 或 'packages/'，
    // 日常 PR 会**永远挂不上**自动合入 —— 不误合，但静默卡死流程，与过度放行同样是事故，
    // 只是形状更安静。
    //
    // 🔴 2026-12-07 盲测修正（tester-767）：本用例原先只取 apps/ 与 packages/ 两个样本，
    //    **`servers/` 维度一个样本都没有**，但注释与 detail 却写着「写宽成 servers/ 时必红」。
    //    实测：两份同步追加 'servers/' → **101/101 全绿、0 红** —— 断言是假守卫；
    //    而写宽成 'servers/' 会让 11 个业务服务永久挂不上（其中 servers/deploy-console/
    //    正是本单要保护的对象，'servers/' 恰是它最容易被写宽成的前缀）。
    //    故**三个维度各取一个样本**，缺一维即假守卫：
    //      apps/     → apps/web-console/src/app.ts（同层业务前端）
    //      servers/  → servers/ai-agent/src/app.module.ts（**非** deploy-console 的普通服务）
    //      packages/ → packages/types/src/index.ts（packages 下、但不在 mp-e2e/src/ 下）
    //    三者都必须照常挂上；把前缀写宽成 'apps/'、'servers/'、'packages/' 任一维时此用例必红。
    {
      const businessFiles = [
        'apps/web-console/src/app.ts',
        'servers/ai-agent/src/app.module.ts',
        'packages/types/src/index.ts',
      ];
      const am = runEnable(enableMerge, { changedFiles: businessFiles });
      const ap = runEnable(prBlock, { changedFiles: businessFiles });
      await tick();
      t(
        'behave:C25 发布闸门外的业务路径必须照常挂上（防过度拦截反证 · apps/servers/packages 三维）',
        am.mutations.length === 1 &&
          !!am.autoMerge &&
          am.failed.length === 0 &&
          ap.mutations.length === 1 &&
          !!ap.autoMerge,
        `files=${businessFiles.join(' + ')} ｜ auto-merge: mutation=${am.mutations.length} ` +
          `autoMerge=${am.autoMerge ? '已挂' : 'null'} ｜ auto-pr: mutation=${ap.mutations.length} ` +
          `autoMerge=${ap.autoMerge ? '已挂' : 'null'}` +
          `（前缀被写宽成 'packages/' / 'servers/' / 'apps/' 任一维时此用例必红 —— ` +
          `三维各一样本，缺维即假守卫）`,
      );
    }

    // ── G1（2026-12-07）：`git mv` 绕过保护前缀闸门 ──
    // 病根：listChangedFiles 只读 filename，不读 previous_filename。于是
    //   git mv servers/deploy-console/src/x.ts apps/portal/src/moved.ts
    // 之后 REST 元素的 filename 落在非保护目录 apps/，闸门判 false ⇒ 保护文件被静默挪走并
    // 自动合入、零 review。真实 PR 的元素是 { filename:<新>, previous_filename:<源>, status:'renamed' }。
    // ⚠️ 本用例用脚本模拟喂等价条目给等价逻辑（**脚本模拟，非真实 PR**）：
    //    runEnable 的 listFiles 替身按 previousFilenames 生成带 previous_filename 的条目。
    {
      // C26 · 该红必须红：源路径受保护、目标路径非保护 → 必须拒挂（两侧 workflow 同时钉）。
      const movedDst = 'apps/portal/src/moved-from-console.ts';
      const optsMoved = {
        changedFiles: [movedDst],
        previousFilenames: { [movedDst]: 'servers/deploy-console/src/pipeline/steps/pull.executor.ts' },
      };
      const am = runEnable(enableMerge, optsMoved);
      const ap = runEnable(prBlock, optsMoved);
      await tick();
      t(
        'behave:C26 git mv 保护路径→非保护目录 必须拒挂（双 workflow，读 previous_filename）',
        am.mutations.length === 0 &&
          am.autoMerge === null &&
          am.notices.length === 1 &&
          am.notices[0].includes('受保护路径') &&
          ap.mutations.length === 0 &&
          ap.autoMerge === null &&
          ap.logs.join(' ').includes('命中受保护路径'),
        `filename=${movedDst} ｜ previous_filename=servers/deploy-console/... ｜ ` +
          `auto-merge: mutation=${am.mutations.length} autoMerge=${am.autoMerge ? '已挂' : 'null'} ｜ ` +
          `auto-pr: mutation=${ap.mutations.length} autoMerge=${ap.autoMerge ? '已挂' : 'null'}` +
          `（只读 filename 的旧实现会判 false→挂上→此用例红；删掉 previous_filename 处理即复现 G1）`,
      );

      // C26b · 不该红不许红：非保护目录内的普通重命名不得误判，两侧都必须照常挂上。
      const renamedDst = 'apps/portal/src/renamed.ts';
      const optsRenamed = {
        changedFiles: [renamedDst],
        previousFilenames: { [renamedDst]: 'apps/portal/src/original.ts' },
      };
      const am2 = runEnable(enableMerge, optsRenamed);
      const ap2 = runEnable(prBlock, optsRenamed);
      await tick();
      t(
        'behave:C26b 非保护目录内普通重命名不得误判（照常挂上，双 workflow）',
        am2.mutations.length === 1 &&
          !!am2.autoMerge &&
          am2.failed.length === 0 &&
          ap2.mutations.length === 1 &&
          !!ap2.autoMerge,
        `filename=${renamedDst} ｜ previous_filename=apps/portal/src/original.ts ｜ ` +
          `auto-merge: mutation=${am2.mutations.length} autoMerge=${am2.autoMerge ? '已挂' : 'null'} ｜ ` +
          `auto-pr: mutation=${ap2.mutations.length} autoMerge=${ap2.autoMerge ? '已挂' : 'null'}` +
          `（把 previous_filename 无差别当受保护、或误把 apps/ 判受保护时此用例必红）`,
      );
    }

    // ── 9455② 常驻回归用例（2026-12-07）──
    // 病根：翻页上限写死 `page <= 10`（× `per_page: 100` = 1000 个文件）。第 11 页起的
    // 受保护文件**从来没被读到过** → hits 为空 → 流程照常挂上自动合入。这是**静默漏判**
    // （不报错、判绿），与 #750/#752「受保护 PR 被自动挂上 MERGE」同型且更难发现。
    // C1（251 个文件）只铺到第 3 页，锁不住 1000 这条线 —— 上限从 10 调到 3 它才红。
    // 下面几条专门钉边界：越过第 10 页（C6）、恰好 1000 且末页满（C7）、1001 最紧边界（C8）。
    //
    // 🔴 不做「满 10 页即判红」（方案 B，已被用户否决 2026-12-06）：那是把静默漏判换成
    //    大 PR 永久卡死。C9 反过来钉住这条 —— 触顶报错必须是「疑似 API 异常」，
    //    文案里不许出现「PR 太大/超过 1000 所以判红」这类意思（否则方案 B 借尸还魂）。
    // 分页次数一律用**实测 per_page** 自洽推算（沿用 C1 的 c1Per 口径 · 台账 9456），
    // 两个 helper 定义在行为用例段之前的模块作用域（auto-pr 的 C11 也要用）。

    // C6 · 核心用例：受保护文件只在**第 11 页**出现 → 必须拒挂。
    // 旧实现（10 页上限）只读到前 1000 个，看不到 'docs/page11-protected.md'，会挂上。
    s = runEnable(enableMerge, {
      changedFiles: [
        ...Array.from({ length: 1000 }, (_, i) => `src/bulk/f${i}.ts`), // 铺满第 1–10 页
        ...Array.from({ length: 19 }, (_, i) => `src/bulk/tail${i}.ts`), // 第 11 页前 19 个
        'docs/page11-protected.md', // 第 1020 个 = 第 11 页最后一个
      ],
    });
    await tick();
    const c6Calls = s.fileListCalls;
    const c6Expect = expectCalls(c6Calls, 1020);
    t(
      'behave:C6 受保护文件在第 11 页仍拒挂（>1000 分页死角）',
      s.mutations.length === 0 &&
        s.failed.length === 0 &&
        s.autoMerge === null &&
        c6Calls.length === c6Expect &&
        c6Calls.every((c, i) => c.page === i + 1) &&
        s.notices.length === 1 &&
        s.notices[0].includes('受保护路径'),
      `mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} ` +
        `notices=${s.notices.length} listFiles=${c6Calls.length} 次` +
        `（应 floor(1020/per_page)+1=${c6Expect} 次；旧 10 页上限只会有 10 次且漏判 → 挂上）`,
    );

    // C7 · 边界：**恰好 1000 个文件且第 10 页满**、无受保护文件 → 必须照常挂上，
    // 且必须多问第 11 页（拿到空页）才算到底。两个方向都锁：
    //   · 少问一页 → 就无法区分「恰好 1000」和「还有第 11 页」，与 C6/C8 一起构成判据；
    //   · 误把「末页满」当异常判红（方案 B）→ mutation=0，这里立刻红。
    s = runEnable(enableMerge, {
      changedFiles: Array.from({ length: 1000 }, (_, i) => `src/bulk/f${i}.ts`),
    });
    await tick();
    const c7Calls = s.fileListCalls;
    const c7Expect = expectCalls(c7Calls, 1000);
    t(
      'behave:C7 恰好 1000 个（末页满）照常挂上且翻到空页为止',
      s.mutations.length === 1 &&
        s.failed.length === 0 &&
        !!s.autoMerge &&
        s.notices.length === 0 &&
        c7Calls.length === c7Expect,
      `mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} ` +
        `listFiles=${c7Calls.length} 次（应 floor(1000/per_page)+1=${c7Expect} 次）`,
    );

    // C8 · 最紧边界：第 **1001** 个文件（第 11 页第一个）是受保护文件 → 必须拒挂。
    // 与 C6 的差别：C6 是「第 11 页里靠后」，C8 是「刚跨过第 10 页的第 1 个」——
    // 只多读一个就够，任何「多翻一页但又中途截断」的半吊子实现会在这里露馅。
    s = runEnable(enableMerge, {
      changedFiles: [
        ...Array.from({ length: 1000 }, (_, i) => `src/bulk/f${i}.ts`),
        'docs/first-of-page11.md',
      ],
    });
    await tick();
    const c8Calls = s.fileListCalls;
    const c8Expect = expectCalls(c8Calls, 1001);
    t(
      'behave:C8 第 1001 个文件受保护必须拒挂（最紧边界）',
      s.mutations.length === 0 &&
        s.failed.length === 0 &&
        s.autoMerge === null &&
        c8Calls.length === c8Expect &&
        s.notices.length === 1 &&
        s.notices[0].includes('受保护路径'),
      `mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} ` +
        `listFiles=${c8Calls.length} 次（应 ${c8Expect} 次）`,
    );

    // C9 · 安全上限（防无限翻页）：替身**每页都返回满页**模拟 API 异常 →
    // 实现必须抛错判红，且文案必须是「疑似 GitHub API 异常：文件列表翻页触顶 200 页」。
    // 🔴 反向断言同样重要：文案里不许出现「PR 太大 / 超过 1000 / 文件数超过上限」这类意思 ——
    //    那会让「大 PR 永远卡死」以另一种名目回来（方案 B，用户 2026-12-06 已否决）。
    // 🔴 也不许改成「静默 break」：那等于保留漏判（C9 的 setFailed=1 就是这条的反证）。
    s = runEnable(enableMerge, { listFilesAlwaysFull: true });
    await tick();
    t(
      'behave:C9 一直满页时触顶 200 页判红且文案为「疑似 GitHub API 异常」',
      s.failed.length === 1 &&
        /疑似 GitHub API 异常：文件列表翻页触顶 200 页/.test(s.failed[0]) &&
        s.mutations.length === 0 &&
        s.notices.length === 0 &&
        !/(PR|合并请求).{0,6}(太大|过大|过多)|超过\s*1000|文件数.{0,4}上限/.test(s.failed[0]),
      s.failed[0] ? s.failed[0].slice(0, 140) : 'setFailed 未被调用 —— 无限翻页无刹车 / 或退化成静默 break',
    );

    // C10 · 回归：不满页时**不许**多问（原实现的 `data.length < per_page` 早停必须保留）。
    // 默认 fixture 只有 2 个文件 → 1 次调用就够。退化成「先翻两页再说」或多问一轮都会红。
    s = runEnable(enableMerge);
    await tick();
    t(
      'behave:C10 不满页只问一次（早停未被破坏）',
      s.fileListCalls.length === 1 && s.mutations.length === 1 && s.failed.length === 0,
      `listFiles=${s.fileListCalls.length} 次（应 1 次）mutation=${s.mutations.length}`,
    );

    // ── 762 盲测响应（2026-12-07）：F1 防御性缺陷 + 行为层加深 ──

    // C13 · F1：`data=null` 不得被当「到底了」。
    // 旧实现返回空列表 → 无受保护路径 → **照挂自动合入**（盲测 AM10 实测 mutations=1），
    // 这是 #396 那一类「异常形态被静默折成正常结果」。修后 helper 抛错 → 外层 catch → setFailed。
    // 三个方向都锁：必须判红、必须不挂、错误文本必须指向 API 异常（而不是被折成空列表后判绿）。
    s = runEnable(enableMerge, { listFilesNullData: true });
    await tick();
    t(
      'behave:C13 data=null 必须判红且不挂（F1 · 假值≠页到底）',
      s.failed.length === 1 &&
        s.mutations.length === 0 &&
        s.autoMerge === null &&
        /疑似 GitHub API 异常/.test(s.failed[0]) &&
        /data 不是数组/.test(s.failed[0]),
      `setFailed=${s.failed.length} mutation=${s.mutations.length} ` +
        `autoMerge=${s.autoMerge ? '已挂' : 'null'} msg=${(s.failed[0] || '').slice(0, 90)}` +
        `（旧实现此处置 mutations=1 —— 静默放行）`,
    );

    // C13b · 762 第三轮复验 ③：`data=null` 注入到**第 3 页**（不是第 1 页）。
    // C13 只注入第 1 页，于是把判据退化成 `if (page === 1 && !Array.isArray(data))`
    // （盲测 R4b）时仓内照样全绿 —— 「只守第 1 页」这条退化没有任何用例能抓。
    // 第 1、2 页满页（各 100 条）→ 第 3 页才拿到 null：判据必须在**任意页**都拦，
    // 且错误文案要点出页号（排查体验：不然只看到「data.map is not a function」）。
    s = runEnable(enableMerge, {
      changedFiles: Array.from({ length: 250 }, (_, i) => `src/f${i}.ts`),
      listFilesNullDataPage: 3,
    });
    await tick();
    t(
      'behave:C13b 第 3 页 data=null 仍判红且不挂（F1 页号覆盖）',
      s.failed.length === 1 &&
        s.mutations.length === 0 &&
        s.autoMerge === null &&
        /疑似 GitHub API 异常/.test(s.failed[0]) &&
        /第 3 页/.test(s.failed[0]) &&
        /data 不是数组/.test(s.failed[0]),
      `setFailed=${s.failed.length} mutation=${s.mutations.length} ` +
        `autoMerge=${s.autoMerge ? '已挂' : 'null'} msg=${(s.failed[0] || '').slice(0, 100)}` +
        `（只守第 1 页的退化在此必红）`,
    );

    // C14/C15 · 762 盲测 ③：最深行为用例从 1020 提到 **2000**。
    // 为什么必须加深：盲测 M6/M7b 证明「在调用点之后 slice(0,1000)」能躲过 1020 的旧用例
    // （截断点取 ≥1021 即隐形，79/79 全绿），而静态断言一旦被绕过就只有行为层能兜住。
    // 2000 条 × per_page=100 → 21 次调用（20 满页 + 1 空页），受保护文件分别落在
    // 第 1800 个（第 18 页中部）与第 2000 个（最后一页最后一个）—— 前者证明「中段不许被截断」，
    // 后者证明「末页最后一个也必须读到」。任何一个「只读前 N 页 / 读完再截断」的实现都会红。
    for (const [label, idx] of [
      ['第 1800 个', 1800],
      ['第 2000 个（最后一个）', 2000],
    ]) {
      s = runEnable(enableMerge, {
        changedFiles: [
          ...Array.from({ length: idx - 1 }, (_, i) => `src/bulk/f${i}.ts`),
          'docs/deep-protected.md', // 第 idx 个
          ...Array.from({ length: 2000 - idx }, (_, i) => `src/bulk/tail${i}.ts`),
        ],
      });
      await tick();
      const deepCalls = s.fileListCalls;
      const deepExpect = expectCalls(deepCalls, 2000);
      t(
        `behave:C14/C15 2000 条且受保护在${label}仍拒挂（深用例）`,
        s.mutations.length === 0 &&
          s.failed.length === 0 &&
          s.autoMerge === null &&
          deepCalls.length === deepExpect &&
          s.notices.length === 1 &&
          s.notices[0].includes('受保护路径'),
        `idx=${idx} mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} ` +
          `listFiles=${deepCalls.length} 次（应 floor(2000/per_page)+1=${deepExpect} 次）` +
          `（「≥1021 处 slice」类绕法在此必红）`,
      );
    }

    // ── 762 第三轮复验 ①（2026-12-07）：最深用例 2000 → **3000**（GitHub listFiles 官方上限）──
    // 盲测 N5 实证的残余洞：深用例上界 2000 < API 真上限 3000，于是 2001–3000 是**无覆盖带** ——
    //   `if (changed.length > 2500) changed.length = 2500;` 这种写法能让
    //   仓内 87/87 + 盲测 38/38 **全绿通关**，而 >2500 文件的 PR 已退回静默漏判。
    // 补到 3000 后，任何阈值落在 2001–3000 的截断都会在这里转红（行为层），无需再靠「想绕法」。
    // 受保护文件分别落在第 **2500** 个（第 25 页末，中后段）与第 **3000** 个（最后一页最后一个）。
    // 期望调用次数 = **ceil(3000/per_page) + 1**（末页满 → 必须再多问一页拿空页才算到底）。
    // per_page=100 时 3000 是整数倍 → ceil(3000/100)+1 = floor(3000/100)+1 = **31 次**；
    // 用实测 per_page 代入（expectCalls 的 floor(N/per)+1 在 N 为整数倍时与 ceil 同值，
    // 非整数倍时才是唯一正确值），这样 per_page 一致改动不会误红（台账 9456 口径）。
    for (const [label, idx] of [
      ['第 2500 个', 2500],
      ['第 3000 个（最后一个）', 3000],
    ]) {
      s = runEnable(enableMerge, {
        changedFiles: [
          ...Array.from({ length: idx - 1 }, (_, i) => `src/bulk/f${i}.ts`),
          'docs/deep-protected.md', // 第 idx 个
          ...Array.from({ length: 3000 - idx }, (_, i) => `src/bulk/tail${i}.ts`),
        ],
      });
      await tick();
      const deepCalls = s.fileListCalls;
      const deepExpect = expectCalls(deepCalls, 3000);
      t(
        `behave:C18/C19 3000 条且受保护在${label}仍拒挂（最深用例 · N5 端口）`,
        s.mutations.length === 0 &&
          s.failed.length === 0 &&
          s.autoMerge === null &&
          deepCalls.length === deepExpect &&
          s.notices.length === 1 &&
          s.notices[0].includes('受保护路径'),
        `idx=${idx} mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} ` +
          `listFiles=${deepCalls.length} 次（应 ceil(3000/per_page)+1=${deepExpect} 次）` +
          `（阈值落在 2001–3000 的截断，如 N5 的 2500，在此必红）`,
      );
    }

    // C20 · 收敛：**恰好 3000 个文件且末页满**、无受保护文件 → 必须照常挂上，
    // 且必须问到第 31 页的空数组才收（少问一页就分不清「恰好 3000」与「还有第 31 页」）。
    // 与 C7（1000 同形状）配成一对：一个钉 10 页时代、一个钉 30 页时代；
    // 同时也是「触顶 200 页」这条刹车不被误触的正面证据（3000 远未触顶 → 不许判红）。
    s = runEnable(enableMerge, {
      changedFiles: Array.from({ length: 3000 }, (_, i) => `src/bulk/f${i}.ts`),
    });
    await tick();
    const c20Calls = s.fileListCalls;
    const c20Expect = expectCalls(c20Calls, 3000);
    t(
      'behave:C20 恰好 3000 个（末页满）照常挂上且翻到空页为止',
      s.mutations.length === 1 &&
        s.failed.length === 0 &&
        !!s.autoMerge &&
        s.notices.length === 0 &&
        c20Calls.length === c20Expect,
      `mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} ` +
        `listFiles=${c20Calls.length} 次（应 ceil(3000/per_page)+1=${c20Expect} 次）` +
        `（少问一页或误触「触顶 200 页」判红时此处必红）`,
    );
  }

  if (prBlock) {
    // 5. 正向：建 PR 后挂上，无 warning
    let s = runEnable(prBlock);
    await tick();
    t(
      'behave:auto-pr 建 PR 后挂上',
      s.mutations.length === 1 && s.warnings.length === 0 && s.logs.join(' ').includes('已启用自动合入'),
      `mutation=${s.mutations.length} warnings=${s.warnings.length}`,
    );

    // AP-draft · 建单参数防呆（2026-12-07）：`draft: true` 是 #764 加的防呆，但当时
    // **没有任何用例**断言建单参数 —— `grep -n "已创建\|pulls.create\|createArgs"` 零命中，
    // 删掉 `draft: true` 后 96 条照样全绿，等于防呆可被静默删除（与 #396 同类）。
    // 复用上面同一次 runEnable(prBlock) 捕获的实参（见 st.createCalls），不另跑一遍。
    const apCreate = s.createCalls;
    const apCreated = apCreate.length === 1 ? apCreate[0] : null;
    t(
      'behave:auto-pr 建 PR 必须默认 draft:true',
      apCreate.length === 1 && !!apCreated && apCreated.draft === true,
      `create 调用 ${apCreate.length} 次，draft=${apCreated ? JSON.stringify(apCreated.draft) : 'N/A'}。` +
        `auto-pr 必须默认 draft：Ready 窗口真实存在，#763 就是在 ready 后 5 秒被合掉的`,
    );
    // 反向断言：实参里不得出现**显式** `draft: false`（把防呆写反、或后面再覆盖一遍都算）。
    // 与上一条分工：删掉 draft 键 → 上条红、本条绿（未显式 false，符合预期）；
    // 改成 draft:false → 两条皆红。
    t(
      'behave:auto-pr 建 PR 实参不得显式 draft:false',
      apCreate.length === 1 &&
        !!apCreated &&
        !(Object.prototype.hasOwnProperty.call(apCreated, 'draft') && apCreated.draft === false),
      apCreated
        ? `draft 键存在=${Object.prototype.hasOwnProperty.call(apCreated, 'draft')} ` +
          `draft=${JSON.stringify(apCreated.draft)}`
        : `未捕获到 create 实参（create 调用 ${apCreate.length} 次）`,
    );

    // 6. 负向：本文件只 warning 不判红（建 PR 才是主职责，判红由 auto-merge.yml 负责）
    s = runEnable(prBlock.replace(/enablePullRequestAutoMerge/g, 'enableAutoMerge'));
    await tick();
    t(
      'behave:auto-pr 负向只 warning 不判红',
      s.warnings.length > 0 && s.failed.length === 0,
      `warnings=${s.warnings.length} setFailed=${s.failed.length}`,
    );

    // ── 9455② · auto-pr.yml 里的**同值副本**必须同步修（2026-12-07）──
    // 为什么必须在这里也测：auto-pr 在「建 PR 的同一步」就挂 auto-merge（#752 实测 +2 秒），
    // 比 auto-merge.yml 的 pull_request 事件更早 —— **只修 auto-merge.yml 等于没修**，
    // 大 PR 会在 auto-pr 这一步就被挂上，后面 auto-merge.yml 再判也救不回来（已挂即幂等跳过）。
    // 三个 copy 的一致性此前没有任何断言，删掉 auto-pr 的循环也不会有用例变红。

    // C11 · auto-pr：受保护文件在第 11 页 → 必须不挂（且只 log 不 warning）。
    s = runEnable(prBlock, {
      changedFiles: [
        ...Array.from({ length: 1000 }, (_, i) => `src/bulk/f${i}.ts`),
        ...Array.from({ length: 19 }, (_, i) => `src/bulk/tail${i}.ts`),
        'docs/page11-protected.md',
      ],
    });
    await tick();
    const c11Calls = s.fileListCalls;
    const c11Expect = expectCalls(c11Calls, 1020);
    t(
      'behave:C11 auto-pr 副本也拒挂第 11 页的受保护文件',
      s.mutations.length === 0 &&
        s.warnings.length === 0 &&
        s.autoMerge === null &&
        c11Calls.length === c11Expect &&
        s.logs.join(' ').includes('命中受保护路径'),
      `mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} ` +
        `listFiles=${c11Calls.length} 次（应 ${c11Expect} 次）`,
    );

    // C11b · auto-pr：恰好 1000 个且末页满、无受保护 → 照常挂上（防误红 + 防漏翻最后一页）。
    s = runEnable(prBlock, {
      changedFiles: Array.from({ length: 1000 }, (_, i) => `src/bulk/f${i}.ts`),
    });
    await tick();
    const c11bCalls = s.fileListCalls;
    const c11bExpect = expectCalls(c11bCalls, 1000);
    t(
      'behave:C11b auto-pr 恰好 1000 个照常挂上（翻到空页为止）',
      s.mutations.length === 1 &&
        s.warnings.length === 0 &&
        !!s.autoMerge &&
        c11bCalls.length === c11bExpect,
      `mutation=${s.mutations.length} listFiles=${c11bCalls.length} 次（应 ${c11bExpect} 次）`,
    );

    // C12 · auto-pr 读失败 / 触顶的处置必须**保持**原语义：warning + 不挂，绝不判红
    //（auto-pr 不是判红的地方，判红归 auto-merge.yml —— 两个 workflow 对同一故障的
    //  处置相反，源码 365 行的注释明写了这点，但此前无断言）。
    // 触顶那一条顺带钉住「两处触顶文案同值」：auto-pr 的 warning 里必须出现
    // 与 auto-merge.yml 完全相同的「疑似 GitHub API 异常：文件列表翻页触顶 200 页」。
    for (const [label, opts, expectText] of [
      ['读失败', { listFilesError: new Error('API rate limited') }, null],
      [
        '一直满页触顶',
        { listFilesAlwaysFull: true },
        /疑似 GitHub API 异常：文件列表翻页触顶 200 页/,
      ],
    ]) {
      s = runEnable(prBlock, { changedFiles: ['src/app.ts'], ...opts });
      await tick();
      t(
        `behave:C12 auto-pr ${label} 只 warning 不判红且不挂`,
        s.warnings.length === 1 &&
          s.failed.length === 0 &&
          s.mutations.length === 0 &&
          s.autoMerge === null &&
          (!expectText || expectText.test(s.warnings[0])),
        `warnings=${s.warnings.length} setFailed=${s.failed.length} mutation=${s.mutations.length} ` +
          `msg=${(s.warnings[0] || '').slice(0, 90)}`,
      );
    }

    // C12b · 762 盲测 F1（auto-pr 侧）：`data=null` → 只 warning、不挂、**不判红**。
    // 与 auto-merge 的处置**不对称是设计**：auto-pr 建 PR 是主职责，判红归 auto-merge.yml
    //（C12 已钉住同一不对称）。这里只锁「不得静默放行」：warnings=1 + mutations=0。
    s = runEnable(prBlock, { changedFiles: ['src/app.ts'], listFilesNullData: true });
    await tick();
    t(
      'behave:C12b auto-pr data=null 只 warning 不判红且不挂（F1）',
      s.warnings.length === 1 &&
        s.failed.length === 0 &&
        s.mutations.length === 0 &&
        s.autoMerge === null &&
        /data 不是数组/.test(s.warnings[0]),
      `warnings=${s.warnings.length} setFailed=${s.failed.length} mutation=${s.mutations.length} ` +
        `msg=${(s.warnings[0] || '').slice(0, 90)}（旧实现 mutations=1 —— 静默放行）`,
    );

    // C12c · 762 第三轮复验 ③（auto-pr 侧）：`data=null` 注入到**第 3 页**。
    // 与 C13b 对称：C12b 只注入第 1 页，抓不到「只守第 1 页」的退化（盲测 R4b）。
    // 处置必须保持 auto-pr 的原语义 —— warning + 不挂 + **不判红**（判红归 auto-merge.yml）。
    s = runEnable(prBlock, {
      changedFiles: Array.from({ length: 250 }, (_, i) => `src/f${i}.ts`),
      listFilesNullDataPage: 3,
    });
    await tick();
    t(
      'behave:C12c auto-pr 第 3 页 data=null 只 warning 不判红且不挂（F1 页号覆盖）',
      s.warnings.length === 1 &&
        s.failed.length === 0 &&
        s.mutations.length === 0 &&
        s.autoMerge === null &&
        /疑似 GitHub API 异常/.test(s.warnings[0]) &&
        /第 3 页/.test(s.warnings[0]) &&
        /data 不是数组/.test(s.warnings[0]),
      `warnings=${s.warnings.length} setFailed=${s.failed.length} mutation=${s.mutations.length} ` +
        `msg=${(s.warnings[0] || '').slice(0, 110)}（只守第 1 页的退化在此必红）`,
    );

    // C16/C17 · 762 盲测 ③ 的 auto-pr 侧对称加深（2000 条，受保护在第 1800 / 第 2000 个）。
    // 与 auto-merge 的 C14/C15 同形状，理由同那里：盲测 M6 是**在 auto-pr 调用点后**
    // `if (changed.length > 1020) changed = changed.slice(0, 1000)`，helper 一字不改 →
    // 静态白名单断言能抓（上面那条），但 1020 的旧行为用例抓不到（截断点 ≥1021 即隐形）。
    // 「不只靠静态断言」要把行为层也铺到 2000，否则同一手法换个文件就只剩一道闸。
    for (const [label, idx] of [
      ['第 1800 个', 1800],
      ['第 2000 个（最后一个）', 2000],
    ]) {
      s = runEnable(prBlock, {
        changedFiles: [
          ...Array.from({ length: idx - 1 }, (_, i) => `src/bulk/f${i}.ts`),
          'docs/deep-protected.md', // 第 idx 个
          ...Array.from({ length: 2000 - idx }, (_, i) => `src/bulk/tail${i}.ts`),
        ],
      });
      await tick();
      const deepCalls = s.fileListCalls;
      const deepExpect = expectCalls(deepCalls, 2000);
      t(
        `behave:C16/C17 auto-pr 2000 条且受保护在${label}仍拒挂（深用例）`,
        s.mutations.length === 0 &&
          s.warnings.length === 0 &&
          s.autoMerge === null &&
          deepCalls.length === deepExpect &&
          s.logs.join(' ').includes('命中受保护路径'),
        `idx=${idx} mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} ` +
          `listFiles=${deepCalls.length} 次（应 floor(2000/per_page)+1=${deepExpect} 次）`,
      );
    }

    // C21/C22 · 762 第三轮复验 ① 的 auto-pr 侧对称加深（**3000** 条，受保护在第 2500 / 第 3000 个）。
    // 与 auto-merge 的 C18/C19 同形状，理由同那里：2001–3000 是盲测 N5 的全绿通关入口，
    // 而两处调用点是**各自独立的副本**（helper 同值、调用点不同），只铺一侧等于只堵一半。
    // 期望调用次数 = ceil(3000/per_page)+1（per_page=100 时 = 31 次）。
    for (const [label, idx] of [
      ['第 2500 个', 2500],
      ['第 3000 个（最后一个）', 3000],
    ]) {
      s = runEnable(prBlock, {
        changedFiles: [
          ...Array.from({ length: idx - 1 }, (_, i) => `src/bulk/f${i}.ts`),
          'docs/deep-protected.md', // 第 idx 个
          ...Array.from({ length: 3000 - idx }, (_, i) => `src/bulk/tail${i}.ts`),
        ],
      });
      await tick();
      const deepCalls = s.fileListCalls;
      const deepExpect = expectCalls(deepCalls, 3000);
      t(
        `behave:C21/C22 auto-pr 3000 条且受保护在${label}仍拒挂（最深用例 · N5 端口）`,
        s.mutations.length === 0 &&
          s.warnings.length === 0 &&
          s.autoMerge === null &&
          deepCalls.length === deepExpect &&
          s.logs.join(' ').includes('命中受保护路径'),
        `idx=${idx} mutation=${s.mutations.length} autoMerge=${s.autoMerge ? '已挂' : 'null'} ` +
          `listFiles=${deepCalls.length} 次（应 ceil(3000/per_page)+1=${deepExpect} 次）`,
      );
    }
  }

  if (syncBlock) {
    // 7. diverged（正常 PR 的最常见形态：head 缺 master 的新提交）→ 必须同步
    let s = runSync(syncBlock, { compare: 'diverged' });
    await tick();
    t(
      'behave:diverged 触发同步',
      s.mutations.length === 1 && s.mutations[0].oid === 'head111' && s.notices.length === 1,
      `mutation=${s.mutations.length} oid=${s.mutations[0] && s.mutations[0].oid}`,
    );

    // 8. behind（tip 是 head 的祖先 → head 已含 master）→ 跳过，别白跑一轮 CI
    s = runSync(syncBlock, { compare: 'behind' });
    await tick();
    t(
      'behave:head 已含 tip 则跳过（安全阀）',
      s.mutations.length === 0 && s.logs.join(' ').includes('无需同步分支'),
      `mutation=${s.mutations.length}`,
    );

    // 9. identical（同一个提交）→ 跳过
    s = runSync(syncBlock, { compare: 'identical' });
    await tick();
    t('behave:identical 跳过', s.mutations.length === 0, `mutation=${s.mutations.length}`);

    // 10. ahead（head 是 tip 的祖先，PR 自己没有提交）→ 也要同步
    s = runSync(syncBlock, { compare: 'ahead' });
    await tick();
    t('behave:ahead 也要同步', s.mutations.length === 1, `mutation=${s.mutations.length}`);

    // 11. 同步失败 → 只 warning 不判红（补齐条件失败 ≠ 该不该合被破坏）
    s = runSync(syncBlock, { compare: 'diverged', graphqlFails: true });
    await tick();
    t(
      'behave:同步失败只 warning',
      s.warnings.length === 1 && s.failed.length === 0,
      `warnings=${s.warnings.length} setFailed=${s.failed.length}`,
    );

    // ── 补修 P1（2026-11-25 盲测）：workflow_run payload 下同步 step 必须整个跳过 ──
    // 这是 step 级 if 的语义：不满足时 GitHub 连脚本都不跑，所以 harness 用 guard 模拟跳过；
    // 守卫缺失时脚本会执行并读 payload.pull_request.number → 崩溃（crashed 非空）→ 转红。
    s = runSync(syncBlock, { event: 'workflow_run', guard: syncStepGuard });
    await tick();
    t(
      'behave:workflow_run 下同步 step 被跳过（不崩溃）',
      s.executed === false && s.mutations.length === 0 && s.failed.length === 0 && !s.crashed,
      `executed=${s.executed} crashed=${s.crashed || '无'} mutation=${s.mutations.length}`,
    );

    // 13（P1 对照组）：pull_request payload 下守卫必须放行，同步照常工作（防止守卫写成恒 false）
    s = runSync(syncBlock, { event: 'pull_request', guard: syncStepGuard });
    await tick();
    t(
      'behave:pull_request 下同步 step 照常执行',
      s.executed === true && s.mutations.length === 1 && !s.crashed,
      `executed=${s.executed} mutation=${s.mutations.length} crashed=${s.crashed || '无'}`,
    );
  }

  if (masterSyncBlock) {
    // 12. 混合一轮：diverged 的同步、identical 的不动、草稿跳过、fork 跳过
    let s = runMasterSync(masterSyncBlock, [
      { number: 501, compare: 'diverged' },
      { number: 502, compare: 'identical' },
      { number: 503, draft: true },
      { number: 504, fork: true },
    ]);
    await tick();
    t(
      'behave:master 前进后只同步落后的 PR',
      s.mutations.length === 1 &&
        s.mutations[0].id === 'PR_501' &&
        s.mutations[0].oid === 'head501' &&
        s.notices.length === 1 &&
        s.failed.length === 0,
      `mutation=${s.mutations.length}（应 1，且只打 #501）draft/fork 被误动即为错`,
    );

    // 13. 全部已含 tip → 一个都不动
    s = runMasterSync(masterSyncBlock, [
      { number: 505, compare: 'behind' },
      { number: 506, compare: 'identical' },
    ]);
    await tick();
    t('behave:都最新则不动', s.mutations.length === 0, `mutation=${s.mutations.length}`);

    // 14. push 事件必须用 payload.after 当基准（零 API），不能退回去问 getBranch
    s = runMasterSync(masterSyncBlock, [{ number: 507, compare: 'diverged' }], { after: 'newmaster1' });
    await tick();
    t(
      'behave:push 事件用 payload.after 当基准',
      s.mutations.length === 1 && s.branchReads === 0,
      `mutation=${s.mutations.length} branchReads=${s.branchReads}（应 0：payload.after 已够，多问一次 API 就是浪费）`,
    );

    // 15. 非 push 场景（没有 after）→ 退回 API 取 base tip，仍然能同步
    s = runMasterSync(masterSyncBlock, [{ number: 508, compare: 'diverged' }]);
    await tick();
    t(
      'behave:无 payload.after 时退回 API 取 tip',
      s.mutations.length === 1 && s.branchReads === 1,
      `mutation=${s.mutations.length} branchReads=${s.branchReads}`,
    );

    // 16. 同步失败 → 只 warning
    s = runMasterSync(masterSyncBlock, [{ number: 509, compare: 'diverged' }], { graphqlFails: true });
    await tick();
    t(
      'behave:master 同步失败只 warning',
      s.warnings.length === 1 && s.failed.length === 0,
      `warnings=${s.warnings.length} setFailed=${s.failed.length}`,
    );
  }

  // ───────────────────── 6. 线上 schema（--schema） ─────────────────────
  if (WITH_SCHEMA) {
    const gql = (q) =>
      JSON.parse(execSync(`gh api graphql -f query=${JSON.stringify(q)}`, { encoding: 'utf8' })).data;

    try {
      // 6.1 mutation 是否真的存在 —— #396 的本质就是"方法不存在却以为存在"
      const mutationFields = gql('{ __type(name:"Mutation"){ fields{ name } } }').__type.fields.map((f) => f.name);
      for (const m of ['enablePullRequestAutoMerge', 'updatePullRequestBranch']) {
        t(`schema:Mutation.${m} 存在`, mutationFields.includes(m), mutationFields.includes(m) ? '' : '线上 schema 里没有这个 mutation');
      }

      // 6.2 expectedHeadOid 的真实类型 vs workflow 里声明的类型
      const fields = gql('{ __type(name:"UpdatePullRequestBranchInput"){ inputFields{ name type{ name ofType{ name } } } } }')
        .__type.inputFields;
      const typeOf = {};
      for (const f of fields) typeOf[f.name] = f.type.name || (f.type.ofType && f.type.ofType.name) || null;
      const declared = (syncBlock.match(/\$oid:\s*([A-Za-z]+)!?/) || [])[1];
      t(
        'schema:expectedHeadOid 类型与声明一致',
        !!declared && declared === typeOf.expectedHeadOid,
        `线上=${typeOf.expectedHeadOid} 声明=${declared}`,
      );

      // 6.3 枚举取值必须在线上枚举里
      const enums = (name) =>
        gql(`{ __type(name:"${name}"){ enumValues{ name } } }`).__type.enumValues.map((v) => v.name);
      const usedMethod = (syncBlock.match(/updateMethod:\s*([A-Z]+)/) || [])[1];
      const branchMethods = enums('PullRequestBranchUpdateMethod');
      t(
        'schema:updateMethod 取值合法',
        branchMethods.includes(usedMethod),
        `${usedMethod} ∈ [${branchMethods.join(',')}]`,
      );
      const mergeMethods = enums('PullRequestMergeMethod');
      t('schema:mergeMethod 取值合法', mergeMethods.includes('MERGE'), `MERGE ∈ [${mergeMethods.join(',')}]`);
    } catch (e) {
      t('schema:核对线上 schema', false, `gh 调用失败：${String(e.message || e).split('\n')[0]}`);
    }
  }

  // ─────────────────────────── 7. 汇总 ───────────────────────────
  const failed = results.filter((r) => !r.ok);
  const pad = (s, n) => s + ' '.repeat(Math.max(0, n - [...s].length));
  console.log('');
  for (const r of results) {
    console.log(`${r.ok ? '✅' : '❌'} ${pad(r.name, 42)} ${r.detail || ''}`);
  }
  console.log(
    `\n${results.length - failed.length}/${results.length} 通过` +
      (WITH_SCHEMA ? '' : '（未含线上 schema；加 --schema 可核 GraphQL 类型）'),
  );
  if (failed.length) {
    console.log('\n失败项：');
    failed.forEach((r) => console.log(`  - ${r.name}: ${r.detail}`));
  }
  process.exit(failed.length ? 1 : 0);
})();
