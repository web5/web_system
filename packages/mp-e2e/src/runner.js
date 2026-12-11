/**
 * 统一 runner：用例发现 / 顺序执行 / 五态汇总 / exit code
 *
 * 五态语义（9817 方案①：新增 UNDETERMINED，对齐 41 §3.9 第三态「不可判定(原因)」）：
 *   PASS          断言全过
 *   FAIL          任一断言失败（exit 1）
 *   UNDETERMINED  不可判定（环境阻断）：断言 message 命中白名单 code
 *                 （41002/4040/4010/1146），跑了但环境塌了，这笔不判（exit 0 默认；
 *                 MP_E2E_UNDETERMINED_AS_FAIL=1 时 exit 1）。🔴 FAIL 优先于本态，防洗白真 bug
 *   BLOCKED       被 README「已知限制」明文条目挡住且确认非产品 bug（不计失败，exit 0）
 *   SKIP          环境不可用（launch 返回 null），runner 统一判（exit 0；MP_E2E_REQUIRE_ENV=1 时 exit 2）
 *
 * 执行模型：版本一致性（git 身份，默认只打印；设 MP_E2E_EXPECT_SHA 才是硬判据）
 * → preflight（keys-guard + pages-guard + 试 launch）→ 顺序扫 casesDir/*.js
 * （文件名排序）→ 每条用例独立 launch/close（隔离语义，避免用例间 storage 污染叠加
 * 已知限制①）。
 */

const fs = require('fs');
const path = require('path');
const { launch, close } = require('./session');
const { assertKeysInSource } = require('./keys-guard');
const { assertPagesRegistered } = require('./pages-guard');
const { checkVersionConsistency } = require('./version-guard');
const { pollPath, switchTab, navigateTo, reLaunch, navigateBack } = require('./navigate');
const { currentPath, stackPaths, pageData, waitForData, tabBarSelected } = require('./page');
const { getStorage, setStorage, removeStorage } = require('./storage');
const { assertEqual, assertOk } = require('./assert');

/**
 * 环境阻断 code 白名单（9817 / 41 §3.9）：只认这 4 个已知环境 code。
 * 🔴 4000 = DTO 校验真失败、5000 = 先查后端日志再定、其余 = 未命中白名单 → 一律维持 FAIL，
 * 防把真 bug 洗白成 UNDETERMINED（Q2 硬约束）。
 */
const ENV_BLOCK_CODES = ['41002', '4040', '4010', '1146'];
// 只认带 code 标签的写法（body.code=4040 / code:4010 / "code":1146 …），
// 避免把金额/笔数里的裸 4040 误判成环境阻断（message 特征）。
const CODE_TOKEN_RE = /(?:body\s*\.\s*)?code['"]?\s*[:=]\s*['"]?(\d{1,6})['"]?/gi;

/**
 * 从一条 FAIL message 里识别环境阻断 code；命中白名单返回 code 字符串，否则 null。
 * 保守规则：message 中只要出现任一「非白名单」code 标签（如 expected code=0 的 0），
 * 即视为含真失败语义 → 返回 null，维持 FAIL（防洗白）。
 */
function detectEnvBlockedCode(message) {
  if (typeof message !== 'string' || !message) return null;
  const found = [];
  CODE_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = CODE_TOKEN_RE.exec(message)) !== null) found.push(m[1]);
  if (found.length === 0) return null;
  // 任一命中非白名单 → 保守 FAIL
  if (found.some((c) => !ENV_BLOCK_CODES.includes(c))) return null;
  return ENV_BLOCK_CODES.includes(found[0]) ? found[0] : null;
}

/** 步骤级执行：PASS / FAIL / UNDETERMINED，不因单条失败中断（迁移自 helper.js L174–187） */
async function run(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    const ms = Date.now() - t0;
    console.log(`  ✅ PASS  ${name}  (${ms}ms)`);
    return { name, status: 'PASS', message: '' };
  } catch (e) {
    const ms = Date.now() - t0;
    const message = String(e && e.message ? e.message : e);
    const code = detectEnvBlockedCode(message);
    if (code) {
      console.log(`  🚦 UNDETERMINED(环境阻断:${code})  ${name}  (${ms}ms)`);
      return { name, status: 'UNDETERMINED', code, message };
    }
    console.log(`  ❌ FAIL  ${name}  (${ms}ms)`);
    console.log(`     ${message}`);
    return { name, status: 'FAIL', message };
  }
}

/**
 * 步骤级 UNDETERMINED（9817 显式上报，仿 ctx.blocked 的声明式用法）。
 * 非白名单 code 一律降级 FAIL——防止把 4000/5000/其他真失败洗白成环境阻断。
 */
function undetermined(name, code, message) {
  const c = String(code == null ? '' : code);
  if (!ENV_BLOCK_CODES.includes(c)) {
    console.log(`  ❌ FAIL  ${name}（非白名单 code=${c || '空'}，不得标记 UNDETERMINED）`);
    return { name, status: 'FAIL', message: `非白名单 code=${c || '空'}；${message || ''}` };
  }
  console.log(`  🚦 UNDETERMINED(环境阻断:${c})  ${name}`);
  if (message) console.log(`     ${message}`);
  return { name, status: 'UNDETERMINED', code: c, message: message || '' };
}

/** 步骤级 BLOCKED（承接 E3 手工 BLOCKED 先例）：须附理由+证据，见 README 附录 A §3.4 口径 */
function blocked(name, message) {
  console.log(`  ⚠️ BLOCKED  ${name}`);
  if (message) console.log(`     ${message}`);
  return { name, status: 'BLOCKED', message: message || '' };
}

/** 用例级 SKIP（环境不可用，runner 统一判，用例/卡上不用写） */
function skipped(name, message) {
  console.log(`  ⏭️  SKIP  ${name}`);
  if (message) console.log(`     ${message}`);
  return { name, status: 'SKIP', message: message || '' };
}

const STATUS_ICON = { PASS: '✅', FAIL: '❌', UNDETERMINED: '🚦', BLOCKED: '⚠️', SKIP: '⏭️' };

/** 五态汇总（泛化自 helper.js L189–194，补 UNDETERMINED/BLOCKED/SKIP 渲染与计数行） */
function summary(results) {
  console.log('\n================ 汇总 ================');
  for (const r of results) {
    const codeTag = r.status === 'UNDETERMINED' && r.code ? `(环境阻断:${r.code})` : '';
    console.log(`  ${STATUS_ICON[r.status] || ''} [${r.status}${codeTag}] ${r.name}${r.message ? ' —— ' + r.message.split('\n')[0] : ''}`);
  }
  const count = (s) => results.filter((r) => r.status === s).length;
  console.log(
    `  合计 ${results.length}：PASS ${count('PASS')} / FAIL ${count('FAIL')} / UNDETERMINED ${count('UNDETERMINED')} / BLOCKED ${count('BLOCKED')} / SKIP ${count('SKIP')}`,
  );
}

/**
 * 由步骤结果推导用例级状态（9817 改四态为五态）：
 * 任一 FAIL → FAIL（真失败优先，防洗白）；否则任一 UNDETERMINED → UNDETERMINED；
 * 全 BLOCKED → BLOCKED；含 SKIP（用例级环境失败）→ SKIP；其余 PASS。
 */
function deriveCaseStatus(steps, fallback) {
  if (fallback) return fallback; // 用例模块自身抛错 / launch 失败
  if (steps.some((s) => s.status === 'FAIL')) return 'FAIL';
  if (steps.some((s) => s.status === 'UNDETERMINED')) return 'UNDETERMINED';
  if (steps.length > 0 && steps.every((s) => s.status === 'BLOCKED')) return 'BLOCKED';
  return 'PASS';
}

/** exit code 语义（统一口径，见 README 第④章） */
function exitCodeOf(results, { envUnavailable }) {
  if (results.some((r) => r.status === 'FAIL')) return 1;
  if (envUnavailable || results.some((r) => r.status === 'SKIP')) {
    return process.env.MP_E2E_REQUIRE_ENV === '1' ? 2 : 0;
  }
  return 0;
}

/** 零用例命中的 exit code：casesDir 空 / --filter 零命中 → 拒绝静默绿（默认 1，strict 2），与 exitCodeOf 的逃生门语义一致 */
function noCasesExitCode() {
  return process.env.MP_E2E_REQUIRE_ENV === '1' ? 2 : 1;
}

/**
 * 整卡全 BLOCKED 开关（README 第④章）：status=BLOCKED 且 steps 非空且全 BLOCKED 的用例，
 * 说明该功能在此基建下无任何有效 PASS/FAIL，不应静默通过。
 * 默认关闭（仅 warning + exit 0），不打破存量合法 BLOCKED（README §⑤① E3 先例：
 * 同卡仍有 E1/E2 PASS）。MP_E2E_BLOCKED_AS_FAIL=1 时打 console.error 并计失败。
 * 与 noCasesExitCode / exitCodeOf 的逃生门语义一致：warning 提示 + 开关控制是否变红。
 * @param {Array<{status: string, steps?: Array<{status: string}>}>} results 用例级结果
 * @param {object} env 注入的环境变量（默认 process.env），便于纯函数单测
 * @returns {number} 0（默认/无整卡全 BLOCKED）或 1（开关打开且有整卡全 BLOCKED）
 */
function blockedAsFailExitCode(results, env = process.env) {
  const wholeBlocked = results.filter(
    (r) =>
      r.status === 'BLOCKED' &&
      Array.isArray(r.steps) &&
      r.steps.length > 0 &&
      r.steps.every((s) => s.status === 'BLOCKED'),
  );
  if (wholeBlocked.length === 0) return 0;

  if (env.MP_E2E_BLOCKED_AS_FAIL !== '1') {
    console.warn(`[mp-e2e] warning: ${wholeBlocked.length} 张用例整卡全 BLOCKED（无有效 PASS/FAIL）——默认不计失败；`);
    console.warn('[mp-e2e] 如需计入失败，设置 MP_E2E_BLOCKED_AS_FAIL=1（README 第④/⑤章）');
    return 0;
  }

  for (const r of wholeBlocked) {
    console.error(`[mp-e2e] 整卡全 BLOCKED：${r.name}（steps 全为 BLOCKED，无有效 PASS/FAIL 断言）`);
  }
  console.error('[mp-e2e] MP_E2E_BLOCKED_AS_FAIL=1：整卡全 BLOCKED 计失败（拒绝静默通过）');
  return 1;
}

/**
 * 整卡 UNDETERMINED 开关（README 第④章，exit code 比照 BLOCKED）：
 * 有用例 status=UNDETERMINED（环境阻断，无有效 PASS/FAIL）时，默认仅 warning + exit 0；
 * 设 MP_E2E_UNDETERMINED_AS_FAIL=1 则打 console.error 并计失败 exit 1。
 * 与 blockedAsFailExitCode 对称，避免「环境塌了却全绿」的假阳性。
 * @param {Array<{status: string, steps?: Array<{status: string}>}>} results 用例级结果
 * @param {object} env 注入环境变量（默认 process.env），便于纯函数单测
 * @returns {number} 0（默认/无 UNDETERMINED）或 1（开关打开且有 UNDETERMINED）
 */
function undeterminedAsFailExitCode(results, env = process.env) {
  const hits = results.filter(
    (r) => r.status === 'UNDETERMINED' && Array.isArray(r.steps) && r.steps.length > 0,
  );
  if (hits.length === 0) return 0;

  if (env.MP_E2E_UNDETERMINED_AS_FAIL !== '1') {
    console.warn(`[mp-e2e] warning: ${hits.length} 张用例判「不可判定（环境阻断）」——默认不计失败；`);
    console.warn('[mp-e2e] 如需计入失败，设置 MP_E2E_UNDETERMINED_AS_FAIL=1（README 第④章）');
    return 0;
  }

  for (const r of hits) {
    const codes = [...new Set(r.steps.filter((s) => s.code).map((s) => s.code))].join(',');
    console.error(`[mp-e2e] 不可判定（环境阻断）：${r.name}（code=${codes || '未记录'}）`);
  }
  console.error('[mp-e2e] MP_E2E_UNDETERMINED_AS_FAIL=1：环境阻断计失败（拒绝静默通过）');
  return 1;
}

/** 用例发现：casesDir 下 *.js 按文件名排序；命名不符合 <字母>-<slug>.js 打 warning（M3） */
function discoverCases(casesDir, filter) {
  if (!fs.existsSync(casesDir)) return [];
  const files = fs.readdirSync(casesDir).filter((f) => f.endsWith('.js')).sort();
  const picked = filter ? files.filter((f) => f.includes(filter)) : files;
  for (const f of picked) {
    if (!/^[A-Z]+-.+\.js$/.test(f)) {
      console.warn(`[mp-e2e] warning: 用例文件名 '${f}' 不符合 '<字母>-<slug>.js' 约定（README 附录 A §3.1）`);
    }
  }
  return picked.map((f) => ({ file: f, letter: f.split('-')[0], abs: path.join(casesDir, f) }));
}

/**
 * 构建用例上下文 ctx。
 * 约定（R4）：用例内引用 storage key 只许 ctx.KEYS.<别名>，禁字面量。
 * tap/dom 断言走 ctx.mp.currentPage() 的 page 对象、sourceShell 走裸 node execSync——
 * 这两类不封装、允许直达（R5，见 README 第③章）。
 */
function buildCtx(mp, cfg, launchCfg, steps) {
  return {
    mp,
    KEYS: cfg.storageKeys,
    // 步骤级 harness
    run: async (name, fn) => {
      const r = await run(name, fn);
      steps.push(r);
      return r;
    },
    blocked: (name, message) => {
      const r = blocked(name, message);
      steps.push(r);
      return r;
    },
    // 9817 方案①：用例显式上报环境阻断（须白名单 code，否则降级 FAIL）
    undetermined: (name, code, message) => {
      const r = undetermined(name, code, message);
      steps.push(r);
      return r;
    },
    // 会话（E3 用例需要在用例内 close→launch 探测跨进程持久化）
    launch: () => launch(launchCfg),
    close,
    // storage
    getStorage,
    setStorage,
    removeStorage,
    // 导航
    pollPath,
    switchTab,
    navigateTo,
    reLaunch,
    navigateBack,
    // 页面读取
    currentPath,
    stackPaths,
    pageData,
    waitForData,
    tabBarSelected,
    // 断言
    assertEqual,
    assertOk,
  };
}

/**
 * runner 编程面。
 * @param {{ configPath: string, filter?: string }} opts
 * @returns {Promise<number>} exit code（0/1/2，语义见 exitCodeOf）
 */
async function runSuite({ configPath, filter }) {
  const appDir = path.dirname(configPath);
  // eslint-disable-next-line
  const cfg = require(configPath);
  const projectPath = cfg.projectPath || appDir;
  const casesDir = path.resolve(appDir, cfg.casesDir || 'tests/e2e/cases');
  const launchCfg = {
    callerDir: appDir,
    projectPath,
    cliPath: cfg.cliPath,
    launchTimeoutMs: cfg.launchTimeoutMs,
  };

  console.log(`[mp-e2e] app=${appDir}`);
  console.log(`[mp-e2e] casesDir=${casesDir}${filter ? ` filter='${filter}'` : ''}`);

  // —— 版本一致性：核对「正在测哪份代码」（默认只打印，设 MP_E2E_EXPECT_SHA 才硬判）——
  // 放在静态守卫之前：连「这是哪份代码」都没确认时，后面的 KEYS/page 对账结论无处安放
  // （2026-11-27 事故：两个 worktree 并存，devtools 开 A、命令跑在 B，结论一度错判）。
  checkVersionConsistency({ projectPath });

  // —— preflight ①：静态守卫（纯文件 IO、秒级，红在 launch 之前）——
  assertKeysInSource({ keys: cfg.storageKeys || {}, srcDir: appDir });
  assertPagesRegistered({
    entryPath: cfg.entryPath,
    casesDir,
    appJsonPath: path.join(appDir, 'app.json'),
  });
  console.log('[mp-e2e] preflight 静态守卫通过（KEYS 对账 + page path 注册校验）');

  const cases = discoverCases(casesDir, filter);
  if (cases.length === 0) {
    console.error('[mp-e2e] 未发现任何用例（casesDir 为空或 --filter 零命中）——拒绝静默绿');
    return noCasesExitCode();
  }

  // —— preflight ②：试 launch 探测环境 ——
  const probe = await launch(launchCfg);
  if (!probe) {
    console.log('\n┌──────────────────────────────────────────────────────────┐');
    console.log('│  ⚠️  环境不可用：全部用例标 SKIP（不计失败）              │');
    console.log('│  排查：① 微信开发者工具已安装 ② 设置→安全设置→服务端口已开 │');
    console.log('│  严格模式：MP_E2E_REQUIRE_ENV=1 时本情形 exit 2            │');
    console.log('└──────────────────────────────────────────────────────────┘');
    const results = cases.map((c) => ({ name: c.file, status: 'SKIP', message: '环境不可用（launch 返回 null）' }));
    summary(results);
    return exitCodeOf(results, { envUnavailable: true });
  }
  await close(probe);

  // —— 顺序执行：每条用例独立 launch/close ——
  const caseResults = [];
  for (const c of cases) {
    console.log(`\n──── ${c.file} ────`);
    // eslint-disable-next-line
    const mod = require(c.abs);
    if (!mod || typeof mod.run !== 'function') {
      caseResults.push({ name: c.file, status: 'FAIL', message: '用例模块须导出 { name, run(ctx) }' });
      continue;
    }
    console.log(`■ ${mod.name || c.file}`);

    const mp = await launch(launchCfg);
    if (!mp) {
      caseResults.push(skipped(mod.name || c.file, '环境不可用（launch 返回 null）'));
      continue;
    }

    const steps = [];
    let fallback = null;
    try {
      const ctx = buildCtx(mp, cfg, launchCfg, steps);
      await mod.run(ctx);
    } catch (e) {
      fallback = 'FAIL';
      steps.push({ name: `${mod.name || c.file}（用例体未捕获异常）`, status: 'FAIL', message: String(e && e.message ? e.message : e) });
      console.log(`  ❌ FAIL  用例体未捕获异常: ${String(e && e.message ? e.message : e)}`);
    } finally {
      await close(mp);
    }

    // M3：步骤号与文件字母前缀一致性（warning，不挡信号）
    for (const s of steps) {
      if (!s.name.startsWith(c.letter)) {
        console.warn(`[mp-e2e] warning: 步骤名 '${s.name}' 与文件字母前缀 '${c.letter}' 不一致（README 附录 A §3.1）`);
      }
    }

    const status = deriveCaseStatus(steps, fallback);
    const failMsg = steps.find((s) => s.status === 'FAIL');
    const undeterminedStep = steps.find((s) => s.status === 'UNDETERMINED');
    caseResults.push({
      name: mod.name || c.file,
      status,
      message: failMsg ? failMsg.message : undeterminedStep ? undeterminedStep.message : '',
      code: undeterminedStep ? undeterminedStep.code : undefined,
      steps,
    });
  }

  summary(caseResults);
  return Math.max(
    exitCodeOf(caseResults, { envUnavailable: false }),
    blockedAsFailExitCode(caseResults),
    undeterminedAsFailExitCode(caseResults),
  );
}

module.exports = {
  run,
  blocked,
  undetermined,
  skipped,
  summary,
  deriveCaseStatus,
  exitCodeOf,
  noCasesExitCode,
  blockedAsFailExitCode,
  undeterminedAsFailExitCode,
  detectEnvBlockedCode,
  discoverCases,
  buildCtx,
  runSuite,
};
