/**
 * 卡 R2 · 端侧补规则 —— **独立盲测**（rd-tester）
 *
 * 纪律：本文件的用例**只从判据真源推导**，不看开发自测（`tests/ledger-rule-parse.test.ts`）：
 *   - `06-A1b实施方案-rd-product.md` §3.2（数字规则表 + 13 行歧义裁决 + 降级）
 *   - §3.3（多笔切分 / 限 5 / intent 判定）
 *   - §3.4（可解词族 / 排除集优先级 / 时段进 time_raw）
 *   - §3.6（10 条风险）、§3.7（23 例）、§7（V4–V14）
 *
 * 断言口径：一律断言到「分」（整数），不断言展示字符串；不经过 wx.request。
 * 反向要求：**任何可记金额不得为 0**（0 元会出一张 ¥0.00 卡，正是本卡要消灭的 bug）。
 */
import { textToAgentJson, cnNumToYuan, splitClauses, extractDateRaw, extractTimeRaw } from '../services/ledger';

type AnyJson = Record<string, any>;

/** 文本 → agentJson（被测主入口） */
function parse(text: string): AnyJson {
  return textToAgentJson(text) as AnyJson;
}

function entriesOf(text: string): AnyJson[] {
  const j = parse(text);
  return Array.isArray(j.entries) ? (j.entries as AnyJson[]) : [];
}

/** 全句首笔金额（判据 §3.7 全部断言 entries[0]） */
function amountOf(text: string, idx = 0): number | null {
  const e = entriesOf(text)[idx];
  return e ? (e.amount_cents as number | null) : null;
}

/** 金额「不得为 0」的守卫：null 合法，0 一律不合法 */
function expectNoZeroAmount(text: string) {
  entriesOf(text).forEach((e) => {
    expect(e.amount_cents).not.toBe(0);
  });
}

// ══════════════════════════════════════════════════════════════════════════════
// §3.2 歧义裁决表 13 行 —— 逐行独立断言（不与其它用例共用期望值）
// ══════════════════════════════════════════════════════════════════════════════
describe('§3.2 歧义裁决表 #1–#13（逐行）', () => {
  it('#1 三十五 → 3500（只给数字没给单位 → 按元）', () => {
    expect(amountOf('午饭三十五')).toBe(3500);
  });

  it('#2 一百二 → 12000（末位降级三前置全满足）', () => {
    expect(amountOf('午饭一百二')).toBe(12000);
  });

  it('#3 一百零五 → 10500（零之后不降）', () => {
    expect(amountOf('午饭一百零五')).toBe(10500);
  });

  it('#4 二百八十八 → 28800（末位紧邻「十」不降）', () => {
    expect(amountOf('午饭二百八十八')).toBe(28800);
  });

  it('#5 两块五 → 250（块后 1 位 = 角，不是 2 元 5 分）', () => {
    expect(amountOf('午饭两块五')).toBe(250);
  });

  it('#6 两块半 → 250（半 = 0.5 个单位）', () => {
    expect(amountOf('午饭两块半')).toBe(250);
  });

  it('#7 十五块八 → 1580（元 + 角）', () => {
    expect(amountOf('午饭十五块八')).toBe(1580);
  });

  it('#8 三十五块八毛 → 3580（元 + 角，毛 = 角）', () => {
    expect(amountOf('午饭三十五块八毛')).toBe(3580);
  });

  it('#9 八毛 → 80（只有毛/角 → 直接按角）', () => {
    expect(amountOf('买菜八毛')).toBe(80);
  });

  it('#10 半斤 → null（非货币量词，绝不 0.5 元）', () => {
    expect(amountOf('买菜半斤')).toBeNull();
  });

  it('#10b 「买菜半斤十块」→ 1000（半斤只作备注素材，不影响金额）', () => {
    expect(amountOf('买菜半斤十块')).toBe(1000);
  });

  it('#11 三十5 → null（中阿混写降级优于猜）', () => {
    expect(amountOf('午饭三十5')).toBeNull();
  });

  it('#12 一万五哦 → 1500000（尾部语气词不进数字串）', () => {
    expect(amountOf('工资一万五哦')).toBe(1500000);
  });

  it('#13 一百五 → 15000（与二百五同构）', () => {
    expect(amountOf('午饭一百五')).toBe(15000);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// §3.2 末位降级表（8 行，独立于 #1–#13 再打一遍边界）
// ══════════════════════════════════════════════════════════════════════════════
describe('§3.2 末位降级表逐行', () => {
  it('两千八 → 280000（前面有「千」→ 降一级）', () => {
    expect(amountOf('午饭两千八')).toBe(280000);
  });

  it('一万二 → 1200000（前面有「万」→ 降一级）', () => {
    expect(amountOf('工资一万二')).toBe(1200000);
  });

  it('十块 → 1000（以「十」开头 → 不降）', () => {
    expect(amountOf('午饭十块')).toBe(1000);
  });

  it('十二 → 1200（以「十」开头 → 不降）', () => {
    expect(amountOf('午饭十二')).toBe(1200);
  });

  it('十五 → 1500（以「十」开头 → 不降）', () => {
    expect(amountOf('午饭十五')).toBe(1500);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// §3.7 组 0 回归（既有阿拉伯行为零回归）
// ══════════════════════════════════════════════════════════════════════════════
describe('§3.7 组 0 · 阿拉伯数字零回归', () => {
  it('午饭35 → 3500 / expense / food', () => {
    const e = entriesOf('午饭35')[0];
    expect(e.amount_cents).toBe(3500);
    expect(e.direction).toBe('expense');
    expect(e.category_code).toBe('food');
  });

  it('35.5元 → 3550（yuanToCents 既有行为不破）', () => {
    expect(amountOf('午饭35.5元')).toBe(3550);
  });

  it('昨天打车18 → date_raw=昨天 / transport / 1800', () => {
    const e = entriesOf('昨天打车18')[0];
    expect(e.date_raw).toBe('昨天');
    expect(e.category_code).toBe('transport');
    expect(e.amount_cents).toBe(1800);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 边界：空/空白/纯标点/无金额/0/亿级/超长/emoji
// ══════════════════════════════════════════════════════════════════════════════
describe('边界输入', () => {
  it('空串 / 纯空白 / 纯标点：不抛、entries 至少 1 笔、金额 null', () => {
    ['', '   ', '，，，', '，', '。'].forEach((t) => {
      const j = parse(t);
      expect(Array.isArray(j.entries)).toBe(true);
      expect((j.entries as AnyJson[]).length).toBeGreaterThanOrEqual(1);
      expect((j.entries as AnyJson[])[0].amount_cents).toBeNull();
      expectNoZeroAmount(t);
    });
  });

  it('空串 intent 应为 clarify（无金额 → 不许伪装成 record）', () => {
    expect(parse('').intent).toBe('clarify');
  });

  it('「记一笔」「午饭」→ clarify + 金额 null（§3.7 #10）', () => {
    ['记一笔', '午饭'].forEach((t) => {
      const j = parse(t);
      expect(j.intent).toBe('clarify');
      expect((j.entries as AnyJson[])[0].amount_cents).toBeNull();
    });
  });

  it('「0」「0.00」不得产出 0 分金额（0 元卡 = 本卡要消灭的 bug）', () => {
    ['午饭0', '午饭0.00', '0', '0.00'].forEach((t) => {
      expectNoZeroAmount(t);
      const a = amountOf(t);
      // 允许 null（降级）；若解析出数字则必须 > 0
      if (a !== null) expect(a).toBeGreaterThan(0);
    });
  });

  it('亿级 100000000：不崩、是整数、不溢出为 0', () => {
    const a = amountOf('买房100000000');
    if (a !== null) {
      expect(Number.isInteger(a)).toBe(true);
      expect(a).toBeGreaterThan(0);
    }
    expectNoZeroAmount('买房100000000');
  });

  it('200 字长文本（无金额）：不崩、entries 1..5、金额 null', () => {
    const long = '今天天气很好我们去吃饭吧'.repeat(20); // 240 字
    expect(long.length).toBeGreaterThanOrEqual(200);
    const es = entriesOf(long);
    expect(es.length).toBeGreaterThanOrEqual(1);
    expect(es.length).toBeLessThanOrEqual(5);
    es.forEach((e) => expect(e.amount_cents).toBeNull());
  });

  it('200 字长文本（尾部带金额）：不崩、entries 1..5、无 0 金额', () => {
    const long = '今天天气很好我们去吃饭吧'.repeat(20) + '午饭35';
    const es = entriesOf(long);
    expect(es.length).toBeGreaterThanOrEqual(1);
    expect(es.length).toBeLessThanOrEqual(5);
    expect(es.some((e) => e.amount_cents === 3500)).toBe(true);
    es.forEach((e) => expect(e.amount_cents).not.toBe(0));
  });

  it('含 emoji：不崩、金额仍可解', () => {
    expect(amountOf('😋今天午饭35🍜')).toBe(3500);
    const j = parse('😋😋💰');
    expect(Array.isArray(j.entries)).toBe(true);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 金额绝不为 0（一批输入统一守卫）
// ══════════════════════════════════════════════════════════════════════════════
describe('金额绝不为 0', () => {
  it('一批不可解析/半可解析输入，amount_cents !== 0（null 允许）', () => {
    [
      '',
      '   ',
      '，，，',
      '记一笔',
      '午饭',
      '午饭0',
      '0',
      '0.00',
      '买菜半斤',
      '午饭三十5',
      '打车', // 无金额
      '打车18，奶茶', // 第 2 段无金额
      '他借了我500', // 借字歧义
      '上上周三买菜', // 排除集 + 无金额
      '晚上八点', // 只有时段
    ].forEach((t) => expectNoZeroAmount(t));
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// §3.3 多笔切分 / 限 5 / intent 判定
// ══════════════════════════════════════════════════════════════════════════════
describe('§3.3 多笔切分', () => {
  it('强分隔「打车18，奶茶15」→ multi / 2 笔 / [1800,1500]', () => {
    const j = parse('打车18，奶茶15');
    expect(j.intent).toBe('multi');
    expect((j.entries as AnyJson[]).length).toBe(2);
    expect((j.entries as AnyJson[]).map((e) => e.amount_cents)).toEqual([1800, 1500]);
  });

  it('弱连接「早饭12还有打车18」→ 2 笔（弱切生效）', () => {
    const es = entriesOf('早饭12还有打车18');
    expect(es.length).toBe(2);
    expect(es.map((e) => e.amount_cents)).toEqual([1200, 1800]);
  });

  it('强 + 弱混用「打车18，奶茶15还有早饭12」→ 3 笔', () => {
    const es = entriesOf('打车18，奶茶15还有早饭12');
    expect(es.length).toBe(3);
    expect(es.map((e) => e.amount_cents)).toEqual([1800, 1500, 1200]);
  });

  it('5 段 → entries.length === 5（上限内不丢）', () => {
    const es = entriesOf('午饭1，午饭2，午饭3，午饭4，午饭5');
    expect(es.length).toBe(5);
    expect(es.map((e) => e.amount_cents)).toEqual([100, 200, 300, 400, 500]);
  });

  it('6 段 → entries.length === 5（§3.7 #13 / V8）', () => {
    const es = entriesOf('午饭1，午饭2，午饭3，午饭4，午饭5，午饭6');
    expect(es.length).toBe(5);
    expect(es.map((e) => e.amount_cents)).toEqual([100, 200, 300, 400, 500]);
  });

  it('7 段 → entries.length === 5，仍取前 5 段', () => {
    const es = entriesOf('午饭1，午饭2，午饭3，午饭4，午饭5，午饭6，午饭7');
    expect(es.length).toBe(5);
    expect(es[4].amount_cents).toBe(500);
  });

  it('6 段时 splitClauses().length - entries.length 应等于丢弃段数 1', () => {
    const text = '午饭1，午饭2，午饭3，午饭4，午饭5，午饭6';
    expect(splitClauses(text).length).toBe(6);
    expect(splitClauses(text).length - entriesOf(text).length).toBe(1);
  });

  it('7 段时丢弃段数应为 2', () => {
    const text = '午饭1，午饭2，午饭3，午饭4，午饭5，午饭6，午饭7';
    expect(splitClauses(text).length).toBe(7);
    expect(splitClauses(text).length - entriesOf(text).length).toBe(2);
  });

  it('全段无金额「打车，奶茶，早饭」→ clarify（避免 multi 全 null 出空卡）', () => {
    const j = parse('打车，奶茶，早饭');
    expect(j.intent).toBe('clarify');
    (j.entries as AnyJson[]).forEach((e) => expect(e.amount_cents).toBeNull());
  });

  it('第 1 段无金额、第 2 段有 → multi + entries[0].amount_cents === null（不得静默丢笔）', () => {
    const j = parse('打车，奶茶15');
    expect(j.intent).toBe('multi');
    const es = j.entries as AnyJson[];
    expect(es.length).toBe(2);
    expect(es[0].amount_cents).toBeNull();
    expect(es[1].amount_cents).toBe(1500);
  });

  it('数字串内部绝不切：「一千二」→ 1 笔 120000（不能被切成 一千 + 二）', () => {
    // 判据：§3.2 末位降级表「两千八 → 280000 分（2800 元）」的同一规则 ⇒ 一千二 = 1200 元 = 120000 分
    const es = entriesOf('一千二');
    expect(es.length).toBe(1);
    expect(es[0].amount_cents).toBe(120000);
  });

  it('数字串内部绝不切：「两千八」→ 1 笔 280000', () => {
    const es = entriesOf('两千八');
    expect(es.length).toBe(1);
    expect(es[0].amount_cents).toBe(280000);
  });

  it('无分隔符的紧凑多笔不误切：「三十五块八毛」→ 1 笔 3580', () => {
    const es = entriesOf('三十五块八毛');
    expect(es.length).toBe(1);
    expect(es[0].amount_cents).toBe(3580);
  });

  it('单笔有金额 → intent === record', () => {
    expect(parse('午饭35').intent).toBe('record');
  });

  it('单笔无金额 → intent === clarify（§3.7 #9）', () => {
    const j = parse('昨天打车');
    expect(j.intent).toBe('clarify');
    expect((j.entries as AnyJson[])[0].amount_cents).toBeNull();
    expect((j.entries as AnyJson[])[0].amount_cents).not.toBe(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// §3.4 时间词：可解词照抄 / 排除集留空 / 时段进 time_raw
// ══════════════════════════════════════════════════════════════════════════════
describe('§3.4-B 排除集必须 date_raw === ""（排除集优先）', () => {
  // §3.4-B 上上周族：上上周N / 上上礼拜N / **上上个星期N** / 上上上周X —— 四支都必须留空
  const excluded = [
    '上上周三',
    '上上礼拜一',
    '上上个星期天',
    '上上个星期一',
    '上上个星期三',
    '上上上周一',
    '前个星期天',
    '礼拜三',
    '5号',
    '前几天',
    '过两天',
  ];

  excluded.forEach((word) => {
    it(`「${word}买菜30」→ date_raw === ''`, () => {
      const e = entriesOf(`${word}买菜30`)[0];
      expect(e.date_raw).toBe('');
      expect(e.amount_cents).toBe(3000);
    });
  });

  it('排除集不得被截成子串：「上上周三」不得变成「上周三」', () => {
    const d = extractDateRaw('上上周三买菜30');
    expect(d).toBe('');
    expect(d).not.toBe('上周三');
    expect(d).not.toBe('周三');
  });

  it('「上上礼拜一」不得变成「上礼拜一」/「礼拜一」', () => {
    const d = extractDateRaw('上上礼拜一买菜30');
    expect(d).toBe('');
  });

  it('「上上个星期天」不得被截成「上个星期天」（差一整周、静默）', () => {
    // §3.4-B 明确列出「上上个星期N」；后端 resolveDate 能解「上个星期N」⇒ 截断即静默错日期
    const d = extractDateRaw('上上个星期天买菜30');
    expect(d).toBe('');
    expect(d).not.toBe('上个星期天');
    expect(d).not.toBe('星期天');
  });

  it('「上上个星期一」不得被截成「上个星期一」', () => {
    expect(extractDateRaw('上上个星期一买菜30')).toBe('');
  });
});

describe('§3.4-A 可解词必须原词照抄进 date_raw', () => {
  it('11月5号 → date_raw === "11月5号"（不是 "11月"）', () => {
    expect(entriesOf('11月5号交房租')[0].date_raw).toBe('11月5号');
  });

  it('上个月3号 → 原词照抄', () => {
    expect(entriesOf('上个月3号交房租')[0].date_raw).toBe('上个月3号');
  });

  it('这个月8号 → 原词照抄', () => {
    expect(entriesOf('这个月8号交房租')[0].date_raw).toBe('这个月8号');
  });

  it('上礼拜一 → 原词照抄', () => {
    expect(entriesOf('上礼拜一交房租3000')[0].date_raw).toBe('上礼拜一');
  });

  it('昨天 → 原词照抄', () => {
    expect(entriesOf('昨天打车18')[0].date_raw).toBe('昨天');
  });

  it('三天前 → 原词照抄（N 支持中文数字）', () => {
    expect(entriesOf('三天前买菜30')[0].date_raw).toBe('三天前');
  });

  it('11月 → 原词照抄（月级）', () => {
    const e = entriesOf('11月物业费二百')[0];
    expect(e.date_raw).toBe('11月');
    expect(e.amount_cents).toBe(20000);
  });
});

describe('§3.4-A 时段/钟点进 time_raw 且不进 date_raw', () => {
  it('「晚上八点吃饭50」→ time_raw === "晚上八点"、date_raw === ""、金额 5000', () => {
    const e = entriesOf('晚上八点吃饭50')[0];
    expect(e.time_raw).toBe('晚上八点');
    expect(e.date_raw).toBe('');
    expect(e.amount_cents).toBe(5000);
  });

  it('「下午三点半」→ time_raw 原样照抄，date_raw === ""', () => {
    const e = entriesOf('下午三点半喝咖啡')[0];
    expect(e.time_raw).toBe('下午三点半');
    expect(e.date_raw).toBe('');
  });

  it('「7点20」→ time_raw 含原词，date_raw === ""', () => {
    const e = entriesOf('7点20买咖啡28')[0];
    expect(e.time_raw).toBe('7点20');
    expect(e.date_raw).toBe('');
  });

  it('「昨天晚上八点吃饭50」→ date_raw === "昨天" + time_raw === "晚上八点"（§3.7 #20 / V12）', () => {
    const e = entriesOf('昨天晚上八点吃饭50')[0];
    expect(e.date_raw).toBe('昨天');
    expect(e.time_raw).toBe('晚上八点');
    expect(e.amount_cents).toBe(5000);
  });

  it('extractTimeRaw 直测：「晚上八点」→ 非空；纯日期「昨天」→ 空', () => {
    expect(extractTimeRaw('晚上八点吃饭')).not.toBe('');
    expect(extractTimeRaw('昨天打车18')).toBe('');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 时间里的数字不得被当金额（开发最易漏）
// ══════════════════════════════════════════════════════════════════════════════
describe('时间数字不得被当金额', () => {
  it('「晚上八点吃饭50」→ 5000（不是 800 / 5800）', () => {
    expect(amountOf('晚上八点吃饭50')).toBe(5000);
  });

  it('「11月5号交房租」→ 金额 null（不得是 1100 或 500）', () => {
    const a = amountOf('11月5号交房租');
    expect(a).toBeNull();
    expect(a).not.toBe(1100);
    expect(a).not.toBe(500);
  });

  it('「上上周三买菜30」→ 3000', () => {
    expect(amountOf('上上周三买菜30')).toBe(3000);
  });

  it('「中午12点吃饭35」→ 3500（12 点不得进金额）', () => {
    expect(amountOf('中午12点吃饭35')).toBe(3500);
  });

  it('「8点买咖啡28」→ 2800', () => {
    expect(amountOf('8点买咖啡28')).toBe(2800);
  });

  it('「下午三点半买菜20」→ 2000（三点半不得进金额）', () => {
    expect(amountOf('下午三点半买菜20')).toBe(2000);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// §3.6 风险 7 · 借字歧义
// ══════════════════════════════════════════════════════════════════════════════
describe('§3.6 风险 7 · 借字歧义', () => {
  it('「借我100」→ clarify + 金额照填 10000 + direction null（不猜方向）', () => {
    const j = parse('借我100');
    expect(j.intent).toBe('clarify');
    const e = (j.entries as AnyJson[])[0];
    expect(e.amount_cents).toBe(10000);
    expect(e.direction).toBeNull();
  });

  it('「他借了我500」→ clarify（不猜方向，不许默认 expense）', () => {
    const j = parse('他借了我500');
    expect(j.intent).toBe('clarify');
    const e = (j.entries as AnyJson[])[0];
    expect(e.direction).toBeNull();
    expect(e.amount_cents).toBe(50000);
  });

  it('「我借给小王200」→ 有「给」不命中歧义 → 给出确定方向（非 clarify）', () => {
    const j = parse('我借给小王200');
    const e = (j.entries as AnyJson[])[0];
    expect(j.intent).not.toBe('clarify');
    expect(e.direction).not.toBeNull();
    expect(e.amount_cents).toBe(20000);
  });

  it('「借了300」→ 无「我」不命中「借+我」歧义：金额 30000 且方向规则自洽', () => {
    const j = parse('借了300');
    const e = (j.entries as AnyJson[])[0];
    expect(e.amount_cents).toBe(30000);
    // direction 为 null 时 intent 必须是 clarify（否则后端整句降级/400）
    if (e.direction === null) expect(j.intent).toBe('clarify');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// §3.7 #21 / V14 结构不变量（批量）
// ══════════════════════════════════════════════════════════════════════════════
describe('结构不变量（V14 / §3.7 #21）', () => {
  const corpus: string[] = [
    '午饭35',
    '午饭三十五',
    '打车18，奶茶15',
    '早饭12还有打车18',
    '昨天打车18',
    '一千二',
    '两块五',
    '上上周三买菜30',
    '午饭1，午饭2，午饭3，午饭4，午饭5，午饭6',
    '打车，奶茶15',
    '记一笔',
    '',
    '借我100',
    '他借了我500',
    '我借给小王200',
    '晚上八点吃饭50',
    '11月5号交房租',
  ];

  it('entries.length ∈ 1..5 且每笔含 5 个必需字段', () => {
    const required = ['direction', 'amount_cents', 'category_code', 'date_raw', 'time_raw'];
    corpus.forEach((t) => {
      const j = parse(t);
      const es = j.entries as AnyJson[];
      expect(Array.isArray(es)).toBe(true);
      expect(es.length).toBeGreaterThanOrEqual(1);
      expect(es.length).toBeLessThanOrEqual(5);
      es.forEach((e) => required.forEach((k) => expect(Object.prototype.hasOwnProperty.call(e, k)).toBe(true)));
    });
  });

  it('非 null 金额一律 Number.isInteger 且 > 0', () => {
    corpus.forEach((t) => {
      entriesOf(t).forEach((e) => {
        if (e.amount_cents !== null) {
          expect(Number.isInteger(e.amount_cents)).toBe(true);
          expect(e.amount_cents).toBeGreaterThan(0);
        }
      });
    });
  });

  it('intent ∈ {record, multi, clarify}', () => {
    corpus.forEach((t) => expect(['record', 'multi', 'clarify']).toContain(parse(t).intent));
  });

  it('direction ∈ {expense, income, null}，且 null 只允许出现在 clarify（借字歧义）', () => {
    corpus.forEach((t) => {
      const j = parse(t);
      (j.entries as AnyJson[]).forEach((e) => {
        expect(['expense', 'income', null]).toContain(e.direction);
        if (e.direction === null) expect(j.intent).toBe('clarify');
      });
    });
  });

  it('record/multi 下方向必须确定（后端 record 缺 direction 会 400）', () => {
    corpus.forEach((t) => {
      const j = parse(t);
      if (j.intent === 'record') {
        (j.entries as AnyJson[]).forEach((e) => {
          expect(e.direction).not.toBeNull();
          expect(e.amount_cents).not.toBeNull(); // record + null 金额 → 后端 400 amount_missing
        });
      }
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// §3.7 #22 纯函数 / droppedCount 不上 agentJson
// ══════════════════════════════════════════════════════════════════════════════
describe('纯函数性与出参洁净度', () => {
  const samples = ['打车18，奶茶15', '午饭三十五', '上上周三买菜30', '借我100', '记一笔'];

  it('同输入调两次，JSON 深度相等（无状态、无随机）', () => {
    samples.forEach((t) => {
      expect(JSON.stringify(parse(t))).toBe(JSON.stringify(parse(t)));
    });
  });

  it('agentJson 里不含 droppedCount / dropped_count（不上后端，§3.3 规则 3）', () => {
    samples.forEach((t) => {
      const s = JSON.stringify(parse(t));
      expect(s).not.toContain('droppedCount');
      expect(s).not.toContain('dropped_count');
    });
  });

  it('6 段 / 7 段时同样不含 droppedCount', () => {
    ['午饭1，午饭2，午饭3，午饭4，午饭5，午饭6', '午饭1，午饭2，午饭3，午饭4，午饭5，午饭6，午饭7'].forEach((t) => {
      expect(JSON.stringify(parse(t))).not.toContain('droppedCount');
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 纯函数直测（cnNumToYuan / splitClauses / extractDateRaw，判据说可 export 直测）
// ══════════════════════════════════════════════════════════════════════════════
describe('纯函数直测', () => {
  it('cnNumToYuan("三十五") 返回 3500（分）', () => {
    expect(cnNumToYuan('三十五')).toBe(3500);
  });

  it('cnNumToYuan("半斤") 返回 null（非货币量词）', () => {
    expect(cnNumToYuan('半斤')).toBeNull();
  });

  it('cnNumToYuan("两台") / ("三个") / ("一份") 返回 null', () => {
    ['两台', '三个', '一份', '五瓶', '两碗'].forEach((t) => expect(cnNumToYuan(t)).toBeNull());
  });

  it('splitClauses("打车18，奶茶15") → 2 段', () => {
    expect(splitClauses('打车18，奶茶15').length).toBe(2);
  });

  it('splitClauses 不在数字串内部切："一千二" → 1 段', () => {
    expect(splitClauses('一千二').length).toBe(1);
  });

  it('splitClauses("") 返回空数组（内部实现允许 0 段），但 textToAgentJson 必须兜到 1 笔', () => {
    // 判据只要求「空输入 entries.length===1」（§3.3 规则 2 / entries.length ∈ 1..5），
    // splitClauses 内部返回 0 段属实现细节，不单独判缺陷 —— 只要外层兜住即可。
    expect(Array.isArray(splitClauses(''))).toBe(true);
    expect(splitClauses('').length).toBe(0);
    expect(entriesOf('').length).toBe(1);
  });

  it('extractDateRaw 排除集优先直测', () => {
    expect(extractDateRaw('上上周三')).toBe('');
    expect(extractDateRaw('5号')).toBe('');
    expect(extractDateRaw('11月5号')).toBe('11月5号');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// normalizeText 零回归：agentJson 仍 === JSON.stringify(textToAgentJson(raw))
// ══════════════════════════════════════════════════════════════════════════════
jest.mock('../utils/request', () => ({
  get: jest.fn(),
  post: jest.fn(() => Promise.resolve({ code: 0, data: { draft: { intent: 'record', entries: [] }, categories: [] } })),
  request: jest.fn(),
}));

describe('normalizeText 零回归（§3.1 第 3 项：不改调用）', () => {
  it('post 收到的 agentJson 严格等于 JSON.stringify(textToAgentJson(rawText))', async () => {
    const { normalizeText } = require('../services/ledger');
    const req = require('../utils/request');
    const raw = '午饭三十五';
    await normalizeText({ rawText: raw, clientTs: Date.now() });
    expect(req.post).toHaveBeenCalledTimes(1);
    const [url, body] = req.post.mock.calls[0];
    expect(url).toBe('/api/ai/ledger/normalize');
    expect(body.agentJson).toBe(JSON.stringify(textToAgentJson(raw)));
    expect(body.rawText).toBe(raw);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 已知缺口（08 §六 已声明）—— 只标注，不写成「当前错行为」的断言来凑绿
// ══════════════════════════════════════════════════════════════════════════════
describe('已知缺口（不计入通过率）', () => {
  // 依据：06 §3.2 规则 A 只覆盖「X块Y（Y 为单字符数字）」⇒ 「35块零8」这类零位写法未定义
  it.todo('缺口1 X块零Y毛（如「35块零8」）：06 §3.2 规则 A 未定义零位角写法，08 §六 已声明');
  // 依据：06 §3.2 规则 A 只到「角」位；分位（Z分）不在规则表内
  it.todo('缺口2 X块Y毛Z分（如「35块8毛5分」）：06 §3.2 规则 C 仅「Z毛/Z角」，分位未覆盖');
  // 依据：06 §3.6 风险 6 明写外币（「打车20美金」）不承诺等价 agent
  it.todo('缺口3 外币（「打车20美金」/「20刀」）：06 §3.6 风险 6，明列已知限制');
  // 依据：06 §3.4-A 周内族只到「上周N / 上礼拜N / 上个星期N / 这周N」，无「下周N」
  it.todo('缺口4 「下周三」族：06 §3.4-A 可解词表无「下周N」，后端 resolveDate 亦无');
});
