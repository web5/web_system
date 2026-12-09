/**
 * ledger-normalize.spec.ts —— 记账 M0 · S2 归一化单测
 *
 * 每个 describe 的标题都带**文档号 + M 号**（`11` M25/M30/M43/M56/M72/M74/M75、`82` §3.2、`78` §2.4），
 * 便于反查口径来源。判据引用规则见 `11` M41/M49：一律写「文档号+编号」，禁止裸写编号。
 *
 * 基准时刻固定注入，**不读系统时钟**（被测函数本身也不读）。
 */
import {
  AMOUNT_MAX_CENTS,
  buildOccurredAtMs,
  checkAmountCents,
  LedgerNormalizeError,
  normalizeLedger,
  parseAgentJson,
  resolveDate,
  type RawAgentPayload,
  type RawEntry,
} from './ledger-normalize';

const TZ = 480; // Asia/Shanghai
const DAY = 86_400_000;

/** 本地时刻 → UTC epoch ms（测试侧独立日历助手，不碰被测模块内部） */
const localMs = (y: number, m: number, d: number, hh = 0, mm = 0): number =>
  Date.UTC(y, m - 1, d, hh, mm) - TZ * 60_000;

/** 取某个 UTC ms 在本地的「小时」（测试侧独立助手） */
const localHourOf = (utcMs: number): number => new Date(utcMs + TZ * 60_000).getUTCHours();

/**
 * 🔴 2026-12-07 修复轮：**已删除**旧的 `periodOfHourForTest(hh)` oracle。
 *
 * 它把 `82` §2.1 的分界抄成 `hh < 13.5`，与被测函数**同病**（`hh` 是整数 ⇒ 13:30–13:59 恒落 noon），
 * 于是「实现错 + oracle 错」互相印证 → 假绿（07 §4.3 点名）。
 * 现在档位期望值一律**表驱动、逐字写死**（见 `82 §6 V6 边界表` 用例），不从被测实现推期望。
 */

/** 主基准：2026-12-07（周一）12:27 —— 与 `82` §3.2 的「午饭三十五 + 12:27 → 今天 12:00」同源 */
const CLIENT_TS = localMs(2026, 12, 7, 12, 27);
/** 次基准：2026-12-07 20:05 —— 用于验证「钟点」不被 clamp 干扰（15:30 已过去） */
const CLIENT_EVENING = localMs(2026, 12, 7, 20, 5);

/** 构造最小 record payload */
const recordPayload = (over: Partial<RawEntry> = {}): RawAgentPayload => ({
  intent: 'record',
  entries: [
    {
      direction: 'expense',
      amount_cents: 3500,
      category_code: 'food',
      date_raw: '',
      note: '午饭',
      confidence: 0.92,
      ...over,
    },
  ],
  question: '',
  query_range: '',
  confidence: 0.92,
});

const run = (payload: RawAgentPayload, clientTs = CLIENT_TS) =>
  normalizeLedger({ agentJson: payload, rawText: '', clientTs, tzOffsetMin: TZ });

// ═══════════════════════════ 金额：`11` M25 / M30 ═══════════════════════════

describe('金额（`11` M25/M30：先判 null 再判范围；0 合法；范围 0..1e8）', () => {
  it('M25/M30 · 0 是合法金额，绝不等于「缺失」', () => {
    const r = run(recordPayload({ amount_cents: 0 }));
    expect(r.draft.entries[0].amountCents).toBe(0);
    expect(r.draft.entries[0].amountCents).not.toBeNull();
    expect(r.warnings).not.toContain('amount_missing');
    expect(r.draft.intent).toBe('record');
  });

  it('M30 · 上限 1e8 恰好合法（闭区间）', () => {
    const r = run(recordPayload({ amount_cents: AMOUNT_MAX_CENTS }));
    expect(r.draft.entries[0].amountCents).toBe(AMOUNT_MAX_CENTS);
    expect(r.warnings).not.toContain('amount_out_of_range');
  });

  it('M30 · 1e8+1 越界 → 该笔降级 clarify，金额置 null', () => {
    const r = run(recordPayload({ amount_cents: AMOUNT_MAX_CENTS + 1 }));
    expect(r.draft.entries[0].amountCents).toBeNull();
    expect(r.draft.intent).toBe('clarify');
    expect(r.warnings).toContain('amount_out_of_range');
  });

  it('M30 · 负数越界 → 降级 clarify', () => {
    const r = run(recordPayload({ amount_cents: -1 }));
    expect(r.draft.entries[0].amountCents).toBeNull();
    expect(r.draft.intent).toBe('clarify');
    expect(r.warnings).toContain('amount_out_of_range');
  });

  it('M25 · 小数分（非整数）非法 → 降级 clarify', () => {
    const r = run(recordPayload({ amount_cents: 12.5 }));
    expect(r.draft.entries[0].amountCents).toBeNull();
    expect(r.warnings).toContain('amount_out_of_range');
  });

  it('M25 · checkAmountCents 直接断言：null 走"缺失"而非被当 0/越界', () => {
    expect(checkAmountCents(null)).toEqual({ kind: 'missing' });
    expect(checkAmountCents(undefined)).toEqual({ kind: 'missing' });
    expect(checkAmountCents(0)).toEqual({ kind: 'valid', value: 0 });
    expect(checkAmountCents(AMOUNT_MAX_CENTS)).toEqual({ kind: 'valid', value: AMOUNT_MAX_CENTS });
    expect(checkAmountCents(AMOUNT_MAX_CENTS + 1)).toEqual({ kind: 'out_of_range' });
  });

  it('M25 · clarify 下 amount_cents=null 是合法缺失，不丢弃、不降级', () => {
    const r = run({
      intent: 'clarify',
      entries: [{ direction: 'expense', amount_cents: null, category_code: 'food', date_raw: '昨天' }],
      question: '这笔多少钱？',
      confidence: 0.7,
    });
    expect(r.draft.intent).toBe('clarify');
    expect(r.draft.entries).toHaveLength(1);
    expect(r.draft.entries[0].amountCents).toBeNull();
    expect(r.warnings).toContain('amount_missing');
  });
});

// ═══════════════════════════ `11` M56 拒收 ═══════════════════════════

describe('M56 · intent=record 且 amount_cents=null → 拒收（S4 映射 4xx）', () => {
  it('③ record + amount null 必须抛带码错误，不得宽松放行', () => {
    expect(() => run(recordPayload({ amount_cents: null }))).toThrow(LedgerNormalizeError);
    try {
      run(recordPayload({ amount_cents: null }));
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(LedgerNormalizeError);
      expect((e as LedgerNormalizeError).code).toBe('amount_missing');
    }
  });
});

// ═══════════════════════════ 方向：`11` M43 / M72 ═══════════════════════════

describe('方向（`11` M43/M72：null 仅 clarify 放行）', () => {
  it('M43 · clarify 下 direction=null 放行', () => {
    const r = run({
      intent: 'clarify',
      entries: [{ direction: null, amount_cents: 3500, category_code: 'food', date_raw: '昨天' }],
      question: '是支出还是收入？',
    });
    expect(r.draft.entries[0].direction).toBeNull();
  });

  it('M43/M70 · 方向不明时**金额必须保住**（成对断言：direction===null 且 amountCents===50000）', () => {
    const r = run({
      intent: 'clarify',
      entries: [{ direction: null, amount_cents: 50000, category_code: 'other', date_raw: '', note: '' }],
      question: '是他借给你还是你借给他？',
    });
    expect(r.draft.entries[0].direction).toBeNull();
    expect(r.draft.entries[0].amountCents).toBe(50000);
  });

  it('M72 · record 遇 direction=null → 整句降级 clarify', () => {
    const r = run(recordPayload({ direction: null }));
    expect(r.draft.intent).toBe('clarify');
    expect(r.draft.entries[0].direction).toBeNull();
  });

  it('M72 · multi 遇 direction=null → 整句降级 clarify（确认卡无方向切换入口）', () => {
    const r = run({
      intent: 'multi',
      entries: [
        { direction: 'expense', amount_cents: 1200, category_code: 'food' },
        { direction: null, amount_cents: 3000, category_code: 'transport' },
      ],
    });
    expect(r.draft.intent).toBe('clarify');
  });

  it('M72 · record + expense 正常保持 record', () => {
    const r = run(recordPayload());
    expect(r.draft.intent).toBe('record');
    expect(r.draft.entries[0].direction).toBe('expense');
  });

  it('值域外的方向字符串 → 视为未判定，record 降级 clarify', () => {
    const r = run(recordPayload({ direction: 'out' as unknown as 'expense' }));
    expect(r.draft.intent).toBe('clarify');
    expect(r.draft.entries[0].direction).toBeNull();
  });
});

// ═══════════════════════════ 日期阶梯：`11` M75 / M74 ═══════════════════════════

describe('日期阶梯（`11` M75：剥时段→排除集→日号族→月级→日级→纯时段→无）', () => {
  it('M74 · `上上周三` → dateRaw="" + dateResolved=false + confidence<0.6，**不得抽出「上周三」**', () => {
    const r = run(recordPayload({ date_raw: '上上周三', amount_cents: 3000, category_code: 'food' }));
    const e = r.draft.entries[0];
    expect(e.dateRaw).toBe('');
    expect(e.dateResolved).toBe(false);
    expect(e.confidence).toBeLessThan(0.6);
    expect(e.dateFromFallback).toBe(true);
    // 金额与分类照抽、整笔不丢（M75 0-bis）
    expect(e.amountCents).toBe(3000);
    expect(e.categoryCode).toBe('food');
    // 反向断言：绝不能是「上周三」那一周
    expect(e.occurredAtMs).not.toBe(localMs(2026, 12, 2));
  });

  it('M74 · `上上礼拜三` 同属超集排除族 → fallback', () => {
    const r = run(recordPayload({ date_raw: '上上礼拜三', amount_cents: 3000 }));
    expect(r.draft.entries[0].dateRaw).toBe('');
    expect(r.draft.entries[0].dateFromFallback).toBe(true);
  });

  it('M74 · 正向对照：`上礼拜三` 必须可解（排除集不得误杀合法词）', () => {
    const r = run(recordPayload({ date_raw: '上礼拜三', amount_cents: 3000, confidence: 0.9 }));
    const e = r.draft.entries[0];
    expect(e.dateRaw).toBe('上礼拜三');
    expect(e.dateFromFallback).toBe(false);
    expect(e.confidence).toBeGreaterThanOrEqual(0.6);
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 2)); // 上周三 = 12-02
  });

  it('M75 顺序红线 · `上上周晚上三`（时段插在排除词中间）仍必须 fallback', () => {
    const r = run(recordPayload({ date_raw: '上上周晚上三', amount_cents: 3000 }));
    const e = r.draft.entries[0];
    expect(e.dateRaw).toBe('');
    expect(e.dateFromFallback).toBe(true);
    expect(e.dateResolved).toBe(false);
  });

  it('M60/M75 step1 · `11月5号` → day + dateRaw 保留原词（不许先命中 N月 变 month）', () => {
    const r = run(recordPayload({ date_raw: '11月5号' }));
    const e = r.draft.entries[0];
    expect(e.dateRaw).toBe('11月5号');
    expect(e.occurredAtMs).toBe(localMs(2026, 11, 5));
  });

  it('M75 step1 · `上个月五号` → day（中文日号归一）', () => {
    const r = run(recordPayload({ date_raw: '上个月五号' }));
    const e = r.draft.entries[0];
    expect(e.dateRaw).toBe('上个月五号');
    expect(e.occurredAtMs).toBe(localMs(2026, 11, 5));
  });

  it('M31 · `上个月` 无日号 → occurredAtMs=null（月级不落具体某天）', () => {
    const r = run(recordPayload({ date_raw: '上个月' }));
    expect(r.draft.entries[0].occurredAtMs).toBeNull();
  });

  it('M31 · `11月` 无日号 → occurredAtMs=null', () => {
    const r = run(recordPayload({ date_raw: '11月' }));
    expect(r.draft.entries[0].occurredAtMs).toBeNull();
  });

  it('M75 step4 · 纯时段 `晚上` → dateRaw="" + 时段进 timeRaw + 落今天 19:00 且**不**标日期没听清', () => {
    // 用 evening 基准：19:00 < 20:05，不受「恒不晚于 clientTs」硬约束影响
    const r = run(recordPayload({ date_raw: '晚上' }), CLIENT_EVENING);
    const e = r.draft.entries[0];
    expect(e.dateRaw).toBe('');
    expect(e.timeRaw).toBe('晚上');
    expect(e.dateResolved).toBe(true); // M75 step4：dateFromFallback=false
    expect(e.dateFromFallback).toBe(false);
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 19, 0));
  });

  it('🔴 C1 甲（12:27 说「晚上」）：19:00 晚于 clientTs → 落该日 00:00 + none + future=true', () => {
    const r = run(recordPayload({ date_raw: '晚上' }));
    const e = r.draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(true);
    // 不得再 clamp 到 clientTs（旧实现）
    expect(e.occurredAtMs).not.toBe(CLIENT_TS);
    expect(e.occurredAtMs).toBeLessThanOrEqual(CLIENT_TS);
  });

  it('🔴 C1 甲：口述时刻晚于 clientTs 时，timePeriod 必须与最终时刻自洽（防「12:27 标 evening」）', () => {
    // 12:27 说「晚上」→ 落 00:00 → 00:00 属凌晨（none），绝不能是 evening
    // 期望值写死（旧版用与被测同病的 periodOfHourForTest 反推，见文件头说明）
    const e = run(recordPayload({ date_raw: '晚上' })).draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(localHourOf(e.occurredAtMs!)).toBe(0);
    expect(e.timePeriod).toBe('none');
  });

  it('M75 step4 · `凌晨` 归 none → 落 00:00，不许并进「晚上」', () => {
    const r = run(recordPayload({ date_raw: '凌晨' }));
    expect(r.draft.entries[0].occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
  });

  it('M75 step5 · 完全没提日期 → precision none + 当场记取 clientTs 档（12:27 → 12:00）', () => {
    const r = run(recordPayload({ date_raw: '' }));
    const e = r.draft.entries[0];
    expect(e.dateRaw).toBe('');
    expect(e.dateResolved).toBe(true);
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 12, 0));
  });

  it('M75 step3 · `昨天` → 前一天 00:00（补记不猜时段）', () => {
    const r = run(recordPayload({ date_raw: '昨天' }));
    expect(r.draft.entries[0].occurredAtMs).toBe(localMs(2026, 12, 6));
  });

  it('M75 step3 · `前天` / `大前天` 各自偏移正确', () => {
    expect(run(recordPayload({ date_raw: '前天' })).draft.entries[0].occurredAtMs).toBe(
      localMs(2026, 12, 5),
    );
    expect(run(recordPayload({ date_raw: '大前天' })).draft.entries[0].occurredAtMs).toBe(
      localMs(2026, 12, 4),
    );
  });

  it('M75 step3 · `明天` → future=true（确认卡强制展开日期）', () => {
    const r = run(recordPayload({ date_raw: '明天' }));
    expect(r.draft.entries[0].future).toBe(true);
    expect(r.draft.entries[0].occurredAtMs).toBe(localMs(2026, 12, 8));
  });

  it('`78` §2.4 · `这周三`（12-09）晚于今天 → future=true', () => {
    const r = run(recordPayload({ date_raw: '这周三' }));
    expect(r.draft.entries[0].future).toBe(true);
  });

  it('M75 step1 · `三天前` → N天前 归 day', () => {
    const r = run(recordPayload({ date_raw: '三天前' }));
    expect(r.draft.entries[0].occurredAtMs).toBe(localMs(2026, 12, 4));
  });

  it('M75 0-bis ④ · 裸 `5号` → fallback（无月上下文时不许猜）', () => {
    const r = run(recordPayload({ date_raw: '5号' }));
    expect(r.draft.entries[0].dateFromFallback).toBe(true);
    expect(r.draft.entries[0].dateRaw).toBe('');
  });

  it('M75 0-bis ④ · 反例：`11月5号` 有月上下文 → **不算**裸 N号，必须可解', () => {
    const r = run(recordPayload({ date_raw: '11月5号' }));
    expect(r.draft.entries[0].dateFromFallback).toBe(false);
  });

  it('M75 0-bis ③ · 裸 `礼拜三`（无「上」前缀）→ fallback', () => {
    const r = run(recordPayload({ date_raw: '礼拜三' }));
    expect(r.draft.entries[0].dateFromFallback).toBe(true);
  });
});

// ═══════════════════════════ occurred_at_ms 三段构造：`82` §3.2 / `83` §1.2 ═══════════════════════════

describe('occurred_at_ms（`82` §3.2：钟点 > 时段 > 当场推断 > 无）', () => {
  it('① 有钟点：`下午三点半` → 15:30（用 evening 基准避开 clamp 干扰）', () => {
    const r = run(recordPayload({ date_raw: '下午三点半' }), CLIENT_EVENING);
    expect(r.draft.entries[0].occurredAtMs).toBe(localMs(2026, 12, 7, 15, 30));
  });

  it('① 有钟点 + 时基：`今天上午十点` → 10:00', () => {
    const r = run(recordPayload({ date_raw: '今天上午十点' }), CLIENT_EVENING);
    expect(r.draft.entries[0].occurredAtMs).toBe(localMs(2026, 12, 7, 10, 0));
  });

  it('② 时段：`昨天下午` → 昨天 15:00', () => {
    const r = run(recordPayload({ date_raw: '昨天下午' }));
    expect(r.draft.entries[0].occurredAtMs).toBe(localMs(2026, 12, 6, 15, 0));
  });

  it('🔴 C1 甲（12:27 说「今天下午三点半」）：15:30 晚于 clientTs → 00:00 + none + future=true（不 clamp）', () => {
    const r = run(recordPayload({ date_raw: '今天下午三点半' }));
    const e = r.draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(true);
    expect(e.occurredAtMs).not.toBe(CLIENT_TS); // 旧实现会 clamp 成 clientTs → 这条会转红
  });

  /**
   * 🔴 B2a / B2b（07 §5.1-bis，用户拍板「甲」）：当场推断路径不再走「超则 00:00 + none + future」。
   *    精确形式 `occurredAtMs = Math.min(代表整点, clientTs)`，`future` **恒 false**。
   *    期望值逐条写死（不调被测函数算），若实现回退成旧口径 → 本用例直接转红。
   */
  it('🔴 B2 · ③ 当场推断：`min(代表整点, clientTs)` 且 future 恒 false（06:05 → 06:05/morning）', () => {
    const early = localMs(2026, 12, 7, 6, 5);
    const e = run(recordPayload({ date_raw: '' }), early).draft.entries[0];
    expect(e.occurredAtMs).toBe(early); // min(09:00, 06:05) = 06:05
    expect(e.timePeriod).toBe('morning');
    expect(e.future).toBe(false);
  });

  it('🔴 C1 甲 · 自洽矩阵：各情形 timePeriod 与 occurredAtMs 都必须等于**写死的期望值**', () => {
    // 每行期望值独立写死：raw / clientTs → occurredAtMs / timePeriod
    const cases: Array<{
      raw: string;
      clientTs: number;
      occurredAtMs: number;
      period: string;
    }> = [
      { raw: '', clientTs: CLIENT_TS, occurredAtMs: localMs(2026, 12, 7, 12, 0), period: 'noon' },
      {
        raw: '晚上',
        clientTs: CLIENT_EVENING,
        occurredAtMs: localMs(2026, 12, 7, 19, 0),
        period: 'evening',
      },
      {
        raw: '下午三点半',
        clientTs: CLIENT_EVENING,
        occurredAtMs: localMs(2026, 12, 7, 15, 30),
        period: 'afternoon',
      },
      {
        raw: '今天上午十点',
        clientTs: CLIENT_EVENING,
        occurredAtMs: localMs(2026, 12, 7, 10, 0),
        period: 'morning',
      },
      {
        raw: '凌晨',
        clientTs: CLIENT_TS,
        occurredAtMs: localMs(2026, 12, 7, 0, 0),
        period: 'none',
      },
      // 越界降级（口述 19:00 > clientTs 12:27）→ 00:00 + none
      {
        raw: '晚上',
        clientTs: CLIENT_TS,
        occurredAtMs: localMs(2026, 12, 7, 0, 0),
        period: 'none',
      },
      // 补记：不猜时段 → 00:00 + none
      {
        raw: '前天',
        clientTs: CLIENT_TS,
        occurredAtMs: localMs(2026, 12, 5, 0, 0),
        period: 'none',
      },
    ];
    for (const c of cases) {
      const e = run(recordPayload({ date_raw: c.raw }), c.clientTs).draft.entries[0];
      expect({ raw: c.raw, at: e.occurredAtMs, period: e.timePeriod }).toEqual({
        raw: c.raw,
        at: c.occurredAtMs,
        period: c.period,
      });
      // 且恒不晚于 clientTs（C1 保留的硬约束方向）
      expect(e.occurredAtMs).toBeLessThanOrEqual(c.clientTs);
    }
  });

  it('③ 补记落 00:00（不猜时段）：`前天午饭`', () => {
    const r = run(recordPayload({ date_raw: '前天' }));
    expect(r.draft.entries[0].occurredAtMs).toBe(localMs(2026, 12, 5, 0, 0));
  });
});

// ═══════════════════════════ resolveDate 直接单测（变异验证的靶点） ═══════════════════════════

describe('resolveDate 直接断言（`11` M75 阶梯顺序）', () => {
  it('排除集命中 → precision none / dateRaw 空 / dateFromFallback true', () => {
    const d = resolveDate('上上周三', CLIENT_TS, TZ);
    expect(d.precision).toBe('none');
    expect(d.dateRaw).toBe('');
    expect(d.dateFromFallback).toBe(true);
    expect(d.dateResolved).toBe(false);
  });

  it('解析用 pin、回填用 raw（`昨天晚上` 的 dateRaw 仍是整串）', () => {
    const d = resolveDate('昨天晚上', CLIENT_TS, TZ);
    expect(d.pin).toBe('昨天'); // 剥掉时段后的串
    expect(d.dateRaw).toBe('昨天晚上'); // 回填照抄原始整串
    expect(d.precision).toBe('day');
    expect(d.dayIdx).toBe(
      Math.floor((localMs(2026, 12, 6) + TZ * 60_000) / DAY),
    );
  });

  it('buildOccurredAtMs 对月级返回 null（M31）', () => {
    const d = resolveDate('上个月', CLIENT_TS, TZ);
    expect(buildOccurredAtMs(d, CLIENT_TS, TZ).occurredAtMs).toBeNull();
  });
});

// ═══════════════════════════ 其它字段：`11` §4 / `78` §2.4 ═══════════════════════════

describe('其它字段（intent / 类目 / 备注 / 置信度 / JSON 解析）', () => {
  it('`11` §4 步骤2 · intent 白名单外 → 按 clarify + warning intent_invalid', () => {
    const r = run({ intent: 'unknown', entries: [{ direction: 'expense', amount_cents: 100 }] });
    expect(r.draft.intent).toBe('clarify');
    expect(r.warnings).toContain('intent_invalid');
  });

  it('`77` §3.2 · 类目白名单外 → other + category_fallback', () => {
    const r = run(recordPayload({ category_code: 'not-a-code' }));
    expect(r.draft.entries[0].categoryCode).toBe('other');
    expect(r.warnings).toContain('category_fallback');
  });

  it('`77` §3.2 · salary 仅 income：expense + salary → other', () => {
    const r = run(recordPayload({ category_code: 'salary', direction: 'expense' }));
    expect(r.draft.entries[0].categoryCode).toBe('other');
    expect(r.warnings).toContain('category_fallback');
  });

  it('`77` §3.2 · salary + income → 保留 salary', () => {
    const r = run(recordPayload({ category_code: 'salary', direction: 'income' }));
    expect(r.draft.entries[0].categoryCode).toBe('salary');
  });

  it('`11` §4 步骤8 · note 为空 → 用类目中文名', () => {
    const r = run(recordPayload({ note: '' }));
    expect(r.draft.entries[0].note).toBe('餐饮');
  });

  it('`339` · note 超 30 字符 → 截断到 30（与 DTO @MaxLength(note) 同值，避免自伤）', () => {
    const r = run(recordPayload({ note: '啊'.repeat(80) }));
    expect(Array.from(r.draft.entries[0].note)).toHaveLength(30);
  });

  it('`339` · note=30 边界：恰好 30 字不截断（能被 DTO 接收）', () => {
    const exact = '啊'.repeat(30);
    const r = run(recordPayload({ note: exact }));
    expect(r.draft.entries[0].note).toBe(exact);
  });

  it('`78` §2.4 · entries 为空时 entries=[] 不报错', () => {
    const r = run({ intent: 'query', entries: [], query_range: 'this_month' });
    expect(r.draft.entries).toEqual([]);
    expect(r.draft.queryRange).toBe('this_month');
  });

  it('`11` §4 步骤1 · 兼容 ```json 围栏与前后杂字', () => {
    const raw = '好的，结果如下：\n```json\n{"intent":"record","entries":[{"direction":"expense","amount_cents":3500}]}\n```\n以上。';
    const r = normalizeLedger({ agentJson: raw, clientTs: CLIENT_TS, tzOffsetMin: TZ });
    expect(r.draft.entries[0].amountCents).toBe(3500);
  });

  it('`11` §4 步骤1 · 无法解析 → 抛 agent_json_invalid', () => {
    expect(() => parseAgentJson('完全不是 JSON')).toThrow(LedgerNormalizeError);
    try {
      parseAgentJson('nope');
    } catch (e) {
      expect((e as LedgerNormalizeError).code).toBe('agent_json_invalid');
    }
  });

  it('置信度缺失 → 回落到 0.5 且被夹在 0..1', () => {
    const r = run(recordPayload({ confidence: undefined as unknown as number }));
    expect(r.draft.entries[0].confidence).toBe(0.5);
  });

  it('multi 两笔 → 两笔都归一化，金额分别保留', () => {
    const r = run({
      intent: 'multi',
      entries: [
        { direction: 'expense', amount_cents: 1200, category_code: 'food' },
        { direction: 'expense', amount_cents: 3000, category_code: 'transport' },
      ],
    });
    expect(r.draft.entries).toHaveLength(2);
    expect(r.draft.entries.map((e) => e.amountCents)).toEqual([1200, 3000]);
  });

  it('tzOffsetMin 默认 480（未传时不报错且等于 Asia/Shanghai）', () => {
    const r = normalizeLedger({ agentJson: recordPayload(), clientTs: CLIENT_TS });
    expect(r.draft.entries[0].tzOffsetMin).toBe(480);
  });
});

// ═══════════ 时间通道 `time_raw`（`82` §3.1/§3.2；盲测 RC-1 回归） ═══════════

/**
 * RC-1（2026-12-07 盲测）根因：`time_raw` 这条入口**从未被读**，且输出 `timeRaw` 被
 * `date_raw` 剥出的时段**覆写**。`82` §3.1 明写 `time_raw` 是「解析 `occurred_at_ms`
 * 时分的输入源之一」，§3.2 步骤 1/2 的输入明列 `time_raw`。
 * 下列用例即以「同一句语义、只换承载字段」的方式锁死两条通道都通、且优先级正确。
 */
describe('时间通道（`82` §3.1/§3.2：time_raw 与 date_raw 共存；钟点 > 时段）', () => {
  it('§3.2 步骤1 · date_raw 带时段 + time_raw 带钟点 → 钟点胜（C-10：11月5号晚上 + 晚上八点半 → 20:30）', () => {
    const r = run(
      recordPayload({ date_raw: '11月5号晚上', time_raw: '晚上八点半', note: '吃饭' }),
      CLIENT_TS,
    );
    const e = r.draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 11, 5, 20, 30));
    expect(localHourOf(e.occurredAtMs as number)).toBe(20);
    expect(e.timePeriod).toBe('evening');
    expect(e.future).toBe(false);
  });

  it('§3.2 步骤1 · time_raw="凌晨两点" 且 date_raw 空 → 02:00 / timePeriod=none（C-12b，旧实现落 12:00）', () => {
    const r = run(recordPayload({ date_raw: '', time_raw: '凌晨两点' }), CLIENT_TS);
    const e = r.draft.entries[0];
    expect(e.occurredAtMs).not.toBeNull();
    expect(localHourOf(e.occurredAtMs as number)).toBe(2);
    // 02:00 属凌晨档 → `82` §2.1 归 none（不许并进晚上）
    expect(e.timePeriod).toBe('none');
  });

  // 🔴 `60` 修复：`:830` 曾把 `period === 'none'` 抹成 `null`，致支4（`:516`）在 time_raw 钟点路径不可达。
  //    下列 4 条把「同一句语义 · 两条通道」钉成对照矩阵：修前第 1 条必红（落 12:00/noon），其余为回归锚。
  it('§3.2 步骤1 · 双通道对照 A：time_raw="凌晨十二点" → 00:00 / none（`60` 修复本体，旧实现落 12:00/noon）', () => {
    const e = run(recordPayload({ date_raw: '', time_raw: '凌晨十二点' }), CLIENT_TS).draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(localHourOf(e.occurredAtMs as number)).toBe(0);
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(false);
  });

  it('§3.2 步骤1 · 双通道对照 B：date_raw="凌晨十二点" → 00:00 / none（改前即此值，作回归锚）', () => {
    const e = run(recordPayload({ date_raw: '凌晨十二点', time_raw: '' }), CLIENT_TS).draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(false);
  });

  it('§3.2 步骤1 · 双通道对照 C：time_raw="凌晨一点" → 01:00（改前改后必须同值，证明只动了 hour=12 那一格）', () => {
    const e = run(recordPayload({ date_raw: '', time_raw: '凌晨一点' }), CLIENT_TS).draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 1, 0));
    expect(localHourOf(e.occurredAtMs as number)).toBe(1);
    expect(e.timePeriod).toBe('none');
  });

  it('§3.2 步骤1 · 双通道对照 D：time_raw="凌晨两点" → 02:00（既有 `:581` 回归锚，确认未被连累）', () => {
    const e = run(recordPayload({ date_raw: '', time_raw: '凌晨两点' }), CLIENT_TS).draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 2, 0));
    expect(localHourOf(e.occurredAtMs as number)).toBe(2);
    expect(e.timePeriod).toBe('none');
  });

  it('§3.2 步骤1 + C1 · time_raw="晚上八点" 晚于 clientTs(12:27) → 该日 00:00 + none + future（D-02b）', () => {
    const r = run(recordPayload({ date_raw: '', time_raw: '晚上八点' }), CLIENT_TS);
    const e = r.draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(true);
  });

  it('§3.1 · time_raw 原样照抄回显，不得被 date_raw 剥出的时段覆写（C-10 的 timeRaw）', () => {
    const r = run(recordPayload({ date_raw: '11月5号晚上', time_raw: '晚上八点半' }), CLIENT_TS);
    expect(r.draft.entries[0].timeRaw).toBe('晚上八点半');
  });

  it('§3.2 步骤2 · 纯时段写在 time_raw（晚上）→ 19:00（CLIENT_EVENING 基准，C-07）', () => {
    const r = run(recordPayload({ date_raw: '', time_raw: '晚上' }), CLIENT_EVENING);
    const e = r.draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 19, 0));
    expect(e.timePeriod).toBe('evening');
    expect(e.timeRaw).toBe('晚上');
  });

  it('🔴 对照组 · 同一语义改由 date_raw 承载，结果必须完全一致（C-07b，防把 date_raw 通道改坏）', () => {
    const viaTimeRaw = run(recordPayload({ date_raw: '', time_raw: '晚上' }), CLIENT_EVENING);
    const viaDateRaw = run(recordPayload({ date_raw: '晚上', time_raw: '' }), CLIENT_EVENING);
    expect(viaDateRaw.draft.entries[0].occurredAtMs).toBe(
      viaTimeRaw.draft.entries[0].occurredAtMs,
    );
    expect(viaDateRaw.draft.entries[0].timePeriod).toBe('evening');
    expect(viaDateRaw.draft.entries[0].timeRaw).toBe('晚上');
  });

  it('C1 · clientTs=当天 00:05 + time_raw="晚上" → 00:00 + none + future=true（D-01，旧实现 future=false）', () => {
    const r = run(
      recordPayload({ date_raw: '', time_raw: '晚上' }),
      localMs(2026, 12, 7, 0, 5),
    );
    const e = r.draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(true);
  });

  it('§3.2 步骤1 · time_raw 钟点与 date_raw 日期分属不同字段 → 两通道并用（昨天 + 下午三点半 → 昨天 15:30）', () => {
    const r = run(recordPayload({ date_raw: '昨天', time_raw: '下午三点半' }), CLIENT_TS);
    const e = r.draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 6, 15, 30));
    expect(e.timePeriod).toBe('afternoon');
  });

  it('§3.2 步骤2 + C1 · time_raw="晚上" 且 clientTs=12:27 → 00:00 + none + future=true（用户口述时刻晚于基准）', () => {
    const e = run(recordPayload({ date_raw: '', time_raw: '晚上' }), CLIENT_TS).draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(true);
    expect(e.timeRaw).toBe('晚上');
  });

  it('§3.2 步骤1 · time_raw="晚上八点半" 且 clientTs=21:00 → 20:30 / evening', () => {
    const e = run(
      recordPayload({ date_raw: '', time_raw: '晚上八点半' }),
      localMs(2026, 12, 7, 21, 0),
    ).draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 20, 30));
    expect(e.timePeriod).toBe('evening');
    expect(e.future).toBe(false);
    expect(e.timeRaw).toBe('晚上八点半');
  });

  it('§3.2 步骤1 + C1 · time_raw="晚上八点半" 且 clientTs=12:27 → 20:30 晚于基准 → 00:00 + none + future=true', () => {
    const e = run(recordPayload({ date_raw: '', time_raw: '晚上八点半' }), CLIENT_TS).draft
      .entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(true);
  });
});

// ═══════════ `82` §2.1 / §6 V6 · 档位边界表（B1：13:30–13:59 曾恒落 noon） ═══════════

/**
 * B1 根因：`periodOfHour(hh)` 的分界写成 `13.5`，而入参 `hh` 是 `getUTCHours()` 的整数结果
 * ⇒ `[13:30,14:00)` 结构性并入 noon（**分支不可达**，07 §2.1）。
 *
 * 本用例走**口述钟点**（path①）精确制造每个边界时刻，期望值逐行写死。
 * `clientTs` 统一取当日 23:59，保证所有口述时刻都不触发 C1 越界降级
 * ⇒ 断言的 `occurredAtMs` 就是「日期 + 钟点」，`timePeriod` 就是该时刻所属档。
 */
describe('档位边界（`82` §2.1 左闭右开 / §6 V6 逐点：11:00、13:30、18:00、06:00）', () => {
  const LATE = localMs(2026, 12, 7, 23, 59);

  const table: Array<{ raw: string; hh: number; mm: number; period: string }> = [
    { raw: '5点59分', hh: 5, mm: 59, period: 'none' }, // [00:00,06:00) 凌晨
    { raw: '6点', hh: 6, mm: 0, period: 'morning' }, // 边界归后一档
    { raw: '10点59分', hh: 10, mm: 59, period: 'morning' },
    { raw: '11点', hh: 11, mm: 0, period: 'noon' }, // 11:00 算中午
    { raw: '11点29分', hh: 11, mm: 29, period: 'noon' },
    { raw: '11点30分', hh: 11, mm: 30, period: 'noon' },
    { raw: '13点29分', hh: 13, mm: 29, period: 'noon' }, // 🔴 B1 起点前一刻
    { raw: '13点30分', hh: 13, mm: 30, period: 'afternoon' }, // 🔴 B1 起点：旧实现落 noon
    { raw: '13点44分', hh: 13, mm: 44, period: 'afternoon' }, // 07 §1 现象值
    { raw: '13点59分', hh: 13, mm: 59, period: 'afternoon' }, // 🔴 B1 窗口最后 1 分钟
    { raw: '14点', hh: 14, mm: 0, period: 'afternoon' }, // 旧实现唯一正确点
    { raw: '17点59分', hh: 17, mm: 59, period: 'afternoon' },
    { raw: '18点', hh: 18, mm: 0, period: 'evening' }, // 18:00 算晚上
    { raw: '23点59分', hh: 23, mm: 59, period: 'evening' },
  ];

  it.each(table)(
    '$raw → $hh:$mm / $period（期望值写死，不由被测实现推导）',
    ({ raw, hh, mm, period }) => {
      const e = run(recordPayload({ date_raw: raw }), LATE).draft.entries[0];
      expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, hh, mm));
      expect(e.timePeriod).toBe(period);
      expect(e.future).toBe(false);
    },
  );

  it('🔴 反向断言：13:30 绝不能再落 12:00 / noon（旧实现的确切错值）', () => {
    const e = run(recordPayload({ date_raw: '13点30分' }), LATE).draft.entries[0];
    expect(e.occurredAtMs).not.toBe(localMs(2026, 12, 7, 12, 0));
    expect(e.timePeriod).not.toBe('noon');
  });
});

// ═══════════ 当场推断 path③（B2a/B2b：`min(代表整点, clientTs)` + future 恒 false） ═══════════

/**
 * 路径③ = 无日期、无钟点、无时段（`date_raw=""`、无 `time_raw`），且日期 = 当天。
 * 期望 `occurredAtMs = Math.min(档位代表整点, clientTs)`，`timePeriod` 由该时刻反推，
 * `future` 恒 `false`（推断值由 clientTs 派生，不可能"还没到"）。
 *
 * 12:27 那行是本轮最关键的不变量：`min(12:00, 12:27) = 12:00` ⇒ 与 `82` §3.2 例、
 * §6 V3、S5 A-01 的 P0 硬断言**逐字不冲突**（甲案零回归）。
 */
describe('当场推断 path③（B2：`min(代表整点, clientTs)`，future 恒 false）', () => {
  const table: Array<{ hh: number; mm: number; expHh: number; expMm: number; period: string }> = [
    // clientTs → occurredAtMs / period（期望值写死；02:00 落 none 档 → 00:00）
    { hh: 2, mm: 0, expHh: 0, expMm: 0, period: 'none' }, // 凌晨档：不造未来，落 00:00（`82` §6 V10 回归项）
    { hh: 6, mm: 30, expHh: 6, expMm: 30, period: 'morning' }, // min(09:00, 06:30)
    { hh: 11, mm: 30, expHh: 11, expMm: 30, period: 'noon' }, // min(12:00, 11:30)
    { hh: 12, mm: 27, expHh: 12, expMm: 0, period: 'noon' }, // min(12:00, 12:27) = 12:00（A-01 零回归）
    { hh: 13, mm: 30, expHh: 13, expMm: 30, period: 'afternoon' }, // P-1330：min(15:00,13:30)
    { hh: 13, mm: 44, expHh: 13, expMm: 44, period: 'afternoon' }, // min(15:00, 13:44)（B1 联动）
    { hh: 14, mm: 0, expHh: 14, expMm: 0, period: 'afternoon' }, // min(15:00, 14:00)
    { hh: 18, mm: 0, expHh: 18, expMm: 0, period: 'evening' }, // `82` §6 V10：18:00 归晚上
    { hh: 19, mm: 30, expHh: 19, expMm: 0, period: 'evening' }, // 回归项：min(19:00, 19:30) = 19:00
  ];

  it.each(table)(
    'clientTs=$hh:$mm → $expHh:$expMm / $period / future=false',
    ({ hh, mm, expHh, expMm, period }) => {
      const clientTs = localMs(2026, 12, 7, hh, mm);
      const e = run(recordPayload({ date_raw: '' }), clientTs).draft.entries[0];
      expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, expHh, expMm));
      expect(e.timePeriod).toBe(period);
      expect(e.future).toBe(false);
      // 硬约束：恒不晚于 clientTs（min 天然满足）
      expect(e.occurredAtMs).toBeLessThanOrEqual(clientTs);
    },
  );

  it('🔴 B2a 反向断言：03:00（凌晨档 none）仍落 00:00 且 future=false（不造未来）', () => {
    const clientTs = localMs(2026, 12, 7, 3, 0);
    const e = run(recordPayload({ date_raw: '' }), clientTs).draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(false);
  });

  it('🔴 补记（前天、无时间）不走推断：仍落 00:00 / none（B2 只作用于「当场记」）', () => {
    const e = run(recordPayload({ date_raw: '前天' }), localMs(2026, 12, 7, 11, 30)).draft
      .entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 5, 0, 0));
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(false);
  });
});

// ═══════════ 反向护栏：`future` 必须**按路径**判，不许在 settle 里一刀切 ═══════════

/**
 * 这是「有没有按路径区分」的唯一探测器（`rd-tester` §9 / `rd-debugger` §5.1-bis）。
 *
 * 两条路径在**甲案**下都会产出 `00:00 + none` 这一族结果，**看着一样，`future` 必须相反**：
 *
 * | 路径 | 输入 | 结果 | `future` | 理由 |
 * |---|---|---|---|---|
 * | ①钟点/②时段（用户**口述**）越界 | `date_raw="晚上"` + clientTs 12:27 | 00:00 / none | **true** | 用户说的 19:00 还没到（C1 甲，D-01/D-03/C-07 家族） |
 * | ③当场推断 | 无任何时间词 + clientTs 11:30 | 11:30 / noon | **false** | 值由 clientTs 派生，不可能"还没到" |
 *
 * 若有人图省事在 `settle()` 公共分支统一改成 `future:false`，上面第 1 行必红；
 * 若统一改成 `true`，第 2 行必红。
 */
describe('反向护栏 · `future` 按路径区分（口述越界 true / path③ 推断 false）', () => {
  it('口述越界 → 00:00 + none + future=**true**（不是 false）', () => {
    const e = run(recordPayload({ date_raw: '晚上' }), CLIENT_TS).draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(true);
  });

  it('口述钟点越界（今天下午三点半 @12:27）→ 00:00 + none + future=**true**', () => {
    const e = run(recordPayload({ date_raw: '今天下午三点半' }), CLIENT_TS).draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(true);
  });

  it('time_raw 口述越界（晚上 @12:27）→ 00:00 + none + future=**true**（C-07/D-01 家族）', () => {
    const e = run(recordPayload({ date_raw: '', time_raw: '晚上' }), CLIENT_TS).draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 0, 0));
    expect(e.timePeriod).toBe('none');
    expect(e.future).toBe(true);
  });

  it('path③ 推断（11:30）→ 11:30 + noon + future=**false**，且**绝不**出现 00:00+future=true', () => {
    const e = run(recordPayload({ date_raw: '' }), localMs(2026, 12, 7, 11, 30)).draft.entries[0];
    expect(e.occurredAtMs).toBe(localMs(2026, 12, 7, 11, 30));
    expect(e.timePeriod).toBe('noon');
    expect(e.future).toBe(false);
    expect([e.occurredAtMs, e.future]).not.toEqual([localMs(2026, 12, 7, 0, 0), true]);
  });
});
