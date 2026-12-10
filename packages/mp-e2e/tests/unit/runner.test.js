const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  run,
  exitCodeOf,
  deriveCaseStatus,
  discoverCases,
  noCasesExitCode,
  blockedAsFailExitCode,
  detectEnvBlockedCode,
  undetermined,
  undeterminedAsFailExitCode,
} = require('../../src/runner');

describe('runner.js exit code 映射（§2.6 口径）', () => {
  const env = process.env.MP_E2E_REQUIRE_ENV;
  afterEach(() => {
    if (env === undefined) delete process.env.MP_E2E_REQUIRE_ENV;
    else process.env.MP_E2E_REQUIRE_ENV = env;
  });

  test('全 PASS → 0', () => {
    expect(exitCodeOf([{ status: 'PASS' }], { envUnavailable: false })).toBe(0);
  });

  test('PASS + BLOCKED 混合 → 0（BLOCKED 不计失败）', () => {
    expect(exitCodeOf([{ status: 'PASS' }, { status: 'BLOCKED' }], { envUnavailable: false })).toBe(0);
  });

  test('≥1 条 FAIL → 1', () => {
    expect(exitCodeOf([{ status: 'PASS' }, { status: 'FAIL' }], { envUnavailable: false })).toBe(1);
  });

  test('环境不可用全 SKIP → 默认 0', () => {
    delete process.env.MP_E2E_REQUIRE_ENV;
    expect(exitCodeOf([{ status: 'SKIP' }, { status: 'SKIP' }], { envUnavailable: true })).toBe(0);
  });

  test('环境不可用全 SKIP + MP_E2E_REQUIRE_ENV=1 → 2', () => {
    process.env.MP_E2E_REQUIRE_ENV = '1';
    expect(exitCodeOf([{ status: 'SKIP' }], { envUnavailable: true })).toBe(2);
  });

  test('执行中环境死亡出现 SKIP + REQUIRE_ENV=1 → 2', () => {
    process.env.MP_E2E_REQUIRE_ENV = '1';
    expect(exitCodeOf([{ status: 'PASS' }, { status: 'SKIP' }], { envUnavailable: false })).toBe(2);
  });

  test('FAIL 优先级高于 SKIP（FAIL + SKIP → 1，不是 2）', () => {
    process.env.MP_E2E_REQUIRE_ENV = '1';
    expect(exitCodeOf([{ status: 'FAIL' }, { status: 'SKIP' }], { envUnavailable: false })).toBe(1);
  });

  test('零用例命中（casesDir 空 / --filter 零命中）→ 默认 exit 1，拒绝静默绿', () => {
    delete process.env.MP_E2E_REQUIRE_ENV;
    expect(noCasesExitCode()).toBe(1);
  });

  test('零用例命中 + MP_E2E_REQUIRE_ENV=1 → exit 2', () => {
    process.env.MP_E2E_REQUIRE_ENV = '1';
    expect(noCasesExitCode()).toBe(2);
  });
});

describe('runner.js 用例级状态推导', () => {
  test('任一步骤 FAIL → 用例 FAIL', () => {
    expect(deriveCaseStatus([{ status: 'PASS' }, { status: 'FAIL' }])).toBe('FAIL');
  });

  test('全 BLOCKED → 用例 BLOCKED；混合 PASS+BLOCKED → PASS', () => {
    expect(deriveCaseStatus([{ status: 'BLOCKED' }])).toBe('BLOCKED');
    expect(deriveCaseStatus([{ status: 'PASS' }, { status: 'BLOCKED' }])).toBe('PASS');
  });

  test('fallback（用例体抛错）覆盖步骤推导', () => {
    expect(deriveCaseStatus([{ status: 'PASS' }], 'FAIL')).toBe('FAIL');
  });
});

describe('runner.js 整卡全 BLOCKED 开关（MP_E2E_BLOCKED_AS_FAIL）', () => {
  // deriveCaseStatus 判为 BLOCKED 的形态：steps 非空且全 BLOCKED
  const wholeBlockedCard = {
    name: 'X. 整卡全 BLOCKED',
    status: 'BLOCKED',
    steps: [
      { name: 'X1', status: 'BLOCKED', message: '已知限制①' },
      { name: 'X2', status: 'BLOCKED', message: '已知限制①' },
    ],
  };

  test('整卡全 BLOCKED + MP_E2E_BLOCKED_AS_FAIL=1 → 1', () => {
    expect(blockedAsFailExitCode([wholeBlockedCard], { MP_E2E_BLOCKED_AS_FAIL: '1' })).toBe(1);
  });

  test('整卡全 BLOCKED + 开关未设置 → 0（存量语义保持）', () => {
    expect(blockedAsFailExitCode([wholeBlockedCard], {})).toBe(0);
  });

  test('整卡全 BLOCKED + 开关值非 1 → 0', () => {
    expect(blockedAsFailExitCode([wholeBlockedCard], { MP_E2E_BLOCKED_AS_FAIL: '0' })).toBe(0);
  });

  test('混合 PASS+BLOCKED（非整卡全 BLOCKED）+ 开关=1 → 0', () => {
    const mixed = {
      name: 'Y. 混合',
      status: 'PASS',
      steps: [{ name: 'Y1', status: 'PASS' }, { name: 'Y2', status: 'BLOCKED' }],
    };
    expect(blockedAsFailExitCode([mixed], { MP_E2E_BLOCKED_AS_FAIL: '1' })).toBe(0);
  });

  test('status=BLOCKED 但无 steps 明细 → 不误判为整卡全 BLOCKED', () => {
    expect(blockedAsFailExitCode([{ name: 'Z', status: 'BLOCKED' }], { MP_E2E_BLOCKED_AS_FAIL: '1' })).toBe(0);
  });
});

describe('runner.js 用例发现', () => {
  test('文件名排序 + filter 子串过滤', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-e2e-cases-'));
    try {
      fs.writeFileSync(path.join(dir, 'B-b.js'), '');
      fs.writeFileSync(path.join(dir, 'A-a.js'), '');
      fs.writeFileSync(path.join(dir, 'C-c.js'), '');
      fs.writeFileSync(path.join(dir, 'README.md'), '');
      const all = discoverCases(dir);
      expect(all.map((c) => c.file)).toEqual(['A-a.js', 'B-b.js', 'C-c.js']);
      expect(all[0].letter).toBe('A');
      const filtered = discoverCases(dir, 'B-');
      expect(filtered.map((c) => c.file)).toEqual(['B-b.js']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('casesDir 不存在 → 空数组', () => {
    expect(discoverCases('/nonexistent-dir-xyz')).toEqual([]);
  });
});

// ===== 9817 方案①：第五态 UNDETERMINED（不可判定-环境阻断）=====
// 口径真源：rd-product §1（态名 UNDETERMINED / 白名单仅 41002·4040·4010·1146 /
// 4000 判真失败·5000 先查日志 / 未命中白名单维持 FAIL / exit code 比照 BLOCKED）
describe('runner.js 环境阻断码识别 detectEnvBlockedCode（9817 白名单）', () => {
  test.each([
    ['body.code=4040', '4040'],
    ['code: 4010', '4010'],
    ['code=41002', '41002'],
    ['"code":1146', '1146'],
    ['请求失败 body.code=4040（路由不存在）', '4040'],
  ])('带 code 标签的白名单码 %s → %s', (msg, code) => {
    expect(detectEnvBlockedCode(msg)).toBe(code);
  });

  test.each([
    ['body.code=4000', '4000 是真产品失败（DTO 校验），禁止洗白'],
    ['code=5000', '5000 先查后端日志再定，不自动判环境阻断'],
    ['code=200', '白名单外的码不判环境阻断'],
    ['code=4041', '近似码不命中'],
  ])('非白名单 %s → null（%s）', (msg) => {
    expect(detectEnvBlockedCode(msg)).toBeNull();
  });

  test('裸数字无 code 标签 → null（message 特征要求，避免误伤金额/计数里的 4040）', () => {
    expect(detectEnvBlockedCode('actual: 4040')).toBeNull();
    expect(detectEnvBlockedCode('共 4040 笔')).toBeNull();
  });

  test('同一 message 出现非白名单码 → 保守维持 FAIL（防洗白）', () => {
    expect(detectEnvBlockedCode('expected code=0; actual code=4040')).toBeNull();
  });

  test('非字符串 / 空 → null', () => {
    expect(detectEnvBlockedCode(null)).toBeNull();
    expect(detectEnvBlockedCode(undefined)).toBeNull();
    expect(detectEnvBlockedCode('')).toBeNull();
  });
});

describe('runner.js 步骤级 undetermined()（9817 显式上报）', () => {
  test('白名单 code → UNDETERMINED，记录 code', () => {
    const r = undetermined('X1 依赖后端', '4040', '路由不存在');
    expect(r.status).toBe('UNDETERMINED');
    expect(r.code).toBe('4040');
  });

  test('非白名单 code → 降级 FAIL（防洗白，Q2 硬约束）', () => {
    const r = undetermined('X1 依赖后端', '4000', 'DTO 校验失败');
    expect(r.status).toBe('FAIL');
  });
});

describe('runner.js 步骤级 run() 自动识别环境阻断（V2）', () => {
  test('断言抛 body.code=4040 → 步骤 UNDETERMINED 并记 code', async () => {
    const r = await run('X1 依赖后端', async () => {
      throw new Error('[FAIL] 响应码\n  expected: 0\n  actual: body.code=4040');
    });
    expect(r.status).toBe('UNDETERMINED');
    expect(r.code).toBe('4040');
  });

  test('断言抛 body.code=4000 → 步骤维持 FAIL（防洗白）', async () => {
    const r = await run('X1 真失败', async () => {
      throw new Error('[FAIL] 响应码\n  expected: 0\n  actual: body.code=4000');
    });
    expect(r.status).toBe('FAIL');
    expect(r.code).toBeUndefined();
  });

  test('普通断言失败 → 步骤 FAIL 不受影响', async () => {
    const r = await run('X1 普通失败', async () => {
      throw new Error('[FAIL] 路径\n  expected: pages/x\n  actual: pages/y');
    });
    expect(r.status).toBe('FAIL');
  });
});

describe('runner.js 用例级状态含 UNDETERMINED', () => {
  test('PASS + UNDETERMINED → UNDETERMINED', () => {
    expect(deriveCaseStatus([{ status: 'PASS' }, { status: 'UNDETERMINED' }])).toBe('UNDETERMINED');
  });

  test('FAIL + UNDETERMINED → FAIL（真失败优先，防洗白）', () => {
    expect(deriveCaseStatus([{ status: 'FAIL' }, { status: 'UNDETERMINED' }])).toBe('FAIL');
  });

  test('全 UNDETERMINED → UNDETERMINED', () => {
    expect(deriveCaseStatus([{ status: 'UNDETERMINED' }, { status: 'UNDETERMINED' }])).toBe('UNDETERMINED');
  });

  test('fallback（用例体抛错）仍覆盖步骤推导', () => {
    expect(deriveCaseStatus([{ status: 'UNDETERMINED' }], 'FAIL')).toBe('FAIL');
  });
});

describe('runner.js exit code 含 UNDETERMINED（比照 BLOCKED）', () => {
  const env = process.env.MP_E2E_REQUIRE_ENV;
  afterEach(() => {
    if (env === undefined) delete process.env.MP_E2E_REQUIRE_ENV;
    else process.env.MP_E2E_REQUIRE_ENV = env;
  });

  test('UNDETERMINED 默认不计失败 → 0', () => {
    delete process.env.MP_E2E_REQUIRE_ENV;
    expect(exitCodeOf([{ status: 'UNDETERMINED' }], { envUnavailable: false })).toBe(0);
  });

  test('UNDETERMINED + FAIL → 1（真失败优先）', () => {
    expect(exitCodeOf([{ status: 'UNDETERMINED' }, { status: 'FAIL' }], { envUnavailable: false })).toBe(1);
  });
});

describe('runner.js 整卡 UNDETERMINED 开关（MP_E2E_UNDETERMINED_AS_FAIL）', () => {
  const cases = [{ name: 'X. 环境阻断', status: 'UNDETERMINED', steps: [{ name: 'X1', status: 'UNDETERMINED', code: '4040' }] }];

  test('有 UNDETERMINED + 开关=1 → 1', () => {
    expect(undeterminedAsFailExitCode(cases, { MP_E2E_UNDETERMINED_AS_FAIL: '1' })).toBe(1);
  });

  test('有 UNDETERMINED + 开关未设 → 0（存量语义保持）', () => {
    expect(undeterminedAsFailExitCode(cases, {})).toBe(0);
  });

  test('有 UNDETERMINED + 开关非 1 → 0', () => {
    expect(undeterminedAsFailExitCode(cases, { MP_E2E_UNDETERMINED_AS_FAIL: '0' })).toBe(0);
  });

  test('无 UNDETERMINED + 开关=1 → 0', () => {
    expect(undeterminedAsFailExitCode([{ name: 'Y', status: 'PASS' }], { MP_E2E_UNDETERMINED_AS_FAIL: '1' })).toBe(0);
  });
});
