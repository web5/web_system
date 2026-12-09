/// <reference types="node" />
/// <reference types="jest" />
// tests/ledger-rule-parse.test.ts
// 卡 R2 · 端侧补规则 TDD（逐例对齐 06-A1b实施方案 §3.7 的 23 例）
//
// 为什么要这组测试：`textToAgentJson` 是 normalize 的 agentJson 唯一来源，
// 规则错一次就差 10 倍且**卡面看着正常**（06 §3.6 风险 1）。所以断言一律到「分」的整数，
// 不断言展示字符串，也不经过 wx.request。
//
// 口径全部照 06，不自创：
//   §3.2 金额三段式（单位 → 裸中文数字+末位降级三前置 → 阿拉伯回落）+ 歧义裁决 13 行
//   §3.3 多笔切分（强/弱）+ MAX_RULE_ENTRIES=5 + intent 判定 + 不产出 direction:null
//   §3.4 时间词可解集照抄 / 排除集优先 → date_raw='' / 时段词进 time_raw
//
// 关键不变式（本卡要消灭的 bug）：解析不出 → amount_cents === null，**绝不是 0**
// （0 是合法金额、后端不拒收 ⇒ 会出一张 ¥0.00 卡）。

jest.mock('../utils/request', () => ({
  get: jest.fn(),
  post: jest.fn(),
  request: jest.fn(),
  getToken: () => 'tk',
  isLoggedOut: () => false,
}));

import {
  textToAgentJson,
  cnNumToYuan,
  splitClauses,
  extractDateRaw,
  extractTimeRaw,
  classify,
} from '../services/ledger';

interface RuleEntry {
  direction: 'expense' | 'income' | null;
  amount_cents: number | null;
  category_code: string;
  date_raw: string;
  time_raw: string;
  note: string;
}

interface RuleAgentJson {
  intent: string;
  entries: RuleEntry[];
  question?: string;
}

const parse = (text: string): RuleAgentJson => textToAgentJson(text) as unknown as RuleAgentJson;
const one = (text: string): RuleEntry => parse(text).entries[0];
const cents = (text: string): number | null => cnNumToYuan(text);

describe('组 0 · 回归（阿拉伯数字既有行为不破）', () => {
  it('#1 午饭35 → 3500 / expense / food', () => {
    const e = one('午饭35');
    expect(e.amount_cents).toBe(3500);
    expect(e.direction).toBe('expense');
    expect(e.category_code).toBe('food');
  });

  it('#2 35.5元 → 3550（yuanToCents 既有行为不破）', () => {
    expect(one('35.5元').amount_cents).toBe(3550);
  });

  it('#3 昨天打车18 → date_raw=昨天 / transport / 1800', () => {
    const e = one('昨天打车18');
    expect(e.date_raw).toBe('昨天');
    expect(e.category_code).toBe('transport');
    expect(e.amount_cents).toBe(1800);
  });
});

describe('组 1 · 中文数字（含末位降级三前置）', () => {
  it('#4 午饭三十五 → 3500（V4 主用例，不是 0、不是 35）', () => {
    const e = one('午饭三十五');
    expect(e.amount_cents).toBe(3500);
    expect(e.category_code).toBe('food');
  });

  it('#5 一百二 / 一百零五 / 二百八十八 → 12000 / 10500 / 28800', () => {
    expect(cents('一百二')).toBe(12000);
    expect(cents('一百零五')).toBe(10500); // 末位在「零」之后 → 不降
    expect(cents('二百八十八')).toBe(28800); // 末位紧邻「十」→ 不降
  });

  it('#6 两千八 / 一万二 / 十块 / 十二 → 280000 / 1200000 / 1000 / 1200', () => {
    expect(cents('两千八')).toBe(280000);
    expect(cents('一万二')).toBe(1200000);
    expect(cents('十块')).toBe(1000);
    expect(cents('十二')).toBe(1200);
    // 表外补两条同族（降幅跟着「最近一个单位」走，不是固定 10 倍）
    expect(cents('一千二百三')).toBe(123000); // 1230 元
    expect(one('一万五哦').amount_cents).toBe(1500000); // 一万五哦 → 15000 元
  });
});

describe('组 2 · 货币单位口径', () => {
  it('#7 两块五 / 两块半 / 十五块八 / 35块8 / 八毛 → 250 / 250 / 1580 / 3580 / 80', () => {
    expect(cents('两块五')).toBe(250);
    expect(cents('两块半')).toBe(250);
    expect(cents('十五块八')).toBe(1580);
    expect(cents('35块8')).toBe(3580);
    expect(cents('八毛')).toBe(80);
    // 元+角混写：毛 = 角
    expect(cents('三十五块八毛')).toBe(3580);
  });
});

describe('组 3 · 不解析（宁可 null 不猜）', () => {
  it('#8 买菜半斤 / 三十5 → null 且 !== 0', () => {
    const half = one('买菜半斤');
    expect(half.amount_cents).toBeNull();
    expect(half.amount_cents).not.toBe(0);

    const mixed = one('三十5');
    expect(mixed.amount_cents).toBeNull();
    expect(mixed.amount_cents).not.toBe(0);
  });
});

describe('组 4 · 降级（不出 ¥0.00 卡）', () => {
  it('#9 昨天打车（无金额）→ clarify + null 且 !== 0', () => {
    const r = parse('昨天打车');
    expect(r.intent).toBe('clarify');
    expect(r.entries[0].amount_cents).toBeNull();
    expect(r.entries[0].amount_cents).not.toBe(0);
  });

  it('#10 记一笔（无金额无方向）→ clarify + null，不抛', () => {
    expect(() => parse('记一笔')).not.toThrow();
    const r = parse('记一笔');
    expect(r.intent).toBe('clarify');
    expect(r.entries[0].amount_cents).toBeNull();
  });
});

describe('组 5 · 多笔切分与上限', () => {
  it('#11 打车18，奶茶15 → multi / 2 笔 / [1800,1500]', () => {
    const r = parse('打车18，奶茶15');
    expect(r.intent).toBe('multi');
    expect(r.entries).toHaveLength(2);
    expect(r.entries.map((e) => e.amount_cents)).toEqual([1800, 1500]);
  });

  it('#12 早饭12还有打车18 → 2 笔（弱连接词切分生效）', () => {
    const r = parse('早饭12还有打车18');
    expect(r.intent).toBe('multi');
    expect(r.entries).toHaveLength(2);
    expect(r.entries.map((e) => e.amount_cents)).toEqual([1200, 1800]);
  });

  it('#13 6 段 → entries.length=5、丢 1 段（droppedCount=1）', () => {
    const text = '打车18，奶茶15，早饭12，地铁3，水果8，房租3000';
    const r = parse(text);
    expect(r.entries).toHaveLength(5);
    // droppedCount 只在端侧内部（06 §3.3 规则 3：不进 agentJson、不上屏）⇒
    // 用「切出的段数 − 保留笔数」断言之，等价于 droppedCount===1。
    expect(splitClauses(text).length).toBe(6);
    expect(splitClauses(text).length - r.entries.length).toBe(1);
    // 前 5 段按出现顺序保留
    expect(r.entries.map((e) => e.amount_cents)).toEqual([1800, 1500, 1200, 300, 800]);
  });

  it('#14 打车18，奶茶（第 2 段无金额）→ multi + 第 2 笔 null', () => {
    const r = parse('打车18，奶茶');
    expect(r.intent).toBe('multi');
    expect(r.entries).toHaveLength(2);
    expect(r.entries[0].amount_cents).toBe(1800);
    expect(r.entries[1].amount_cents).toBeNull();
  });
});

describe('组 6 · 时间词（只识别 + 照抄，排除集优先）', () => {
  it('#15 11月物业费二百 → date_raw=11月 / 20000', () => {
    const e = one('11月物业费二百');
    expect(e.date_raw).toBe('11月');
    expect(e.amount_cents).toBe(20000);
  });

  it('#16 上上周三买菜30 → date_raw=\'\' 且 !== \'上周三\' / 3000', () => {
    const e = one('上上周三买菜30');
    expect(e.date_raw).toBe('');
    expect(e.date_raw).not.toBe('上周三');
    expect(e.amount_cents).toBe(3000);
    expect(['food', 'shopping']).toContain(e.category_code);
  });

  it('#17 上礼拜一交房租3000 → date_raw=上礼拜一（可解词族照抄）', () => {
    expect(one('上礼拜一交房租3000').date_raw).toBe('上礼拜一');
  });

  it('#18 5号交房租（裸日号，同句无月份）→ date_raw=\'\'', () => {
    expect(one('5号交房租').date_raw).toBe('');
  });

  it('#19 11月5号交房租 → date_raw=11月5号（不是 11月）', () => {
    const d = one('11月5号交房租').date_raw;
    expect(d).toBe('11月5号');
    expect(d).not.toBe('11月');
  });

  it('#20 昨天晚上八点吃饭50 → date_raw=昨天 + time_raw=晚上八点', () => {
    const e = one('昨天晚上八点吃饭50');
    expect(e.date_raw).toBe('昨天');
    expect(e.time_raw).toBe('晚上八点');
    expect(e.amount_cents).toBe(5000);
  });
});

describe('组 7 · 形状与纯函数', () => {
  it('#21 agentJson 结构合法：整数分 / 1..5 笔 / 5 个必需字段齐', () => {
    const samples = [
      '午饭35',
      '午饭三十五',
      '打车18，奶茶15',
      '昨天打车',
      '记一笔',
      '11月物业费二百',
      '上上周三买菜30',
      '昨天晚上八点吃饭50',
      '打车18，奶茶15，早饭12，地铁3，水果8，房租3000',
    ];
    samples.forEach((s) => {
      const r = parse(s);
      expect(r.entries.length).toBeGreaterThanOrEqual(1);
      expect(r.entries.length).toBeLessThanOrEqual(5);
      expect(['record', 'multi', 'clarify']).toContain(r.intent);
      r.entries.forEach((e) => {
        if (e.amount_cents !== null) {
          expect(Number.isInteger(e.amount_cents)).toBe(true);
          expect(e.amount_cents).toBeGreaterThan(0); // 绝不 0（v7）
        }
        expect(typeof e.category_code).toBe('string');
        expect(e.category_code.length).toBeGreaterThan(0);
        expect(typeof e.date_raw).toBe('string');
        expect(typeof e.time_raw).toBe('string');
        expect(typeof e.note).toBe('string');
        expect('direction' in e).toBe(true);
        expect('amount_cents' in e).toBe(true);
      });
    });
  });

  it('#22 同输入调两次 → 输出深度相等（纯函数、无状态）', () => {
    const a = parse('打车18，奶茶15');
    const b = parse('打车18，奶茶15');
    expect(a).toEqual(b);
    expect(parse('午饭三十五')).toEqual(parse('午饭三十五'));
  });
});

describe('组 8 · 性能冒烟（只防正则回溯爆炸，不作性能承诺）', () => {
  it('#23 1000 次解析「打车18，奶茶15，早饭12」总耗时 < 200ms', () => {
    const t0 = Date.now();
    for (let i = 0; i < 1000; i += 1) textToAgentJson('打车18，奶茶15，早饭12');
    const cost = Date.now() - t0;
    expect(cost).toBeLessThan(200);
  });
});

// 盲测 D1 回归（09-R2独立盲测-rd-tester §四 D1）：
// `上上个星期天` 曾被截成 `上个星期天` —— 后端 resolveDate 能解 `上个星期N`（= 上一个自然周）
// ⇒ 用户说「上上周」被记成「上周」，静默差一整周（06 §3.4-B / §3.6 风险 9）。
// 根因：排除集第一支写成 `上上(?:周|礼拜|星期)`，星期族**漏了中间的「个」**。
describe('组 6b · 盲测 D1 回归（上上个星期族不得截子串）', () => {
  it('D1-a 上上个星期天买菜30 → date_raw=\'\' 且金额 3000，不是「上个星期天」', () => {
    const e = one('上上个星期天买菜30');
    expect(e.date_raw).toBe('');
    expect(e.date_raw).not.toBe('上个星期天');
    expect(e.amount_cents).toBe(3000);
  });

  it('D1-b 上上个星期一买菜30 → date_raw=\'\'（不是「上个星期一」）', () => {
    const e = one('上上个星期一买菜30');
    expect(e.date_raw).toBe('');
    expect(e.date_raw).not.toBe('上个星期一');
    expect(e.amount_cents).toBe(3000);
  });

  it('D1-c 上上个星期三买菜30 → date_raw=\'\'（不是「上个星期三」）', () => {
    const e = one('上上个星期三买菜30');
    expect(e.date_raw).toBe('');
    expect(e.date_raw).not.toBe('上个星期三');
    expect(e.amount_cents).toBe(3000);
  });

  it('D1-d 上上上个星期天 → date_raw=\'\'（靠 index 1 命中排除集）', () => {
    expect(extractDateRaw('上上上个星期天')).toBe('');
    expect(extractDateRaw('上上上个星期天')).not.toBe('上个星期天');
    expect(one('上上上个星期天买菜30').amount_cents).toBe(3000);
  });

  it('D1-e 反向护栏：上个星期天 → \'上个星期天\'（排除集没误杀可解词）', () => {
    const e = one('上个星期天买菜30');
    expect(e.date_raw).toBe('上个星期天');
    expect(e.amount_cents).toBe(3000);
  });
});

// D1 残留（周族）回归（09-R2独立盲测-rd-tester §八 R-1/R-2）：
// `上上个周三` 曾被截成裸 `周三`（后端只当**本周**三解 ⇒ 静默差 14 天）；
// `上上个周日/周天` 同族；`上个周日` 被截成 `周日` ⇒ 静默差 7 天，
// 且后端裸周规则对「上个周日」本会因前字「个」跳过、落今天 —— 端侧截断把「落今天」变成了「记成本周日」。
// 根因：上一轮 `(?:个)?` 只挂在「星期」前，`周` 族没有「裸礼拜N」那种兜底支。
// 这 3 条 tester 盲测文件里**没有**（盲测首轮只覆盖 `上上个星期X` 与 `上上周三`），所以「blind 变绿」不能当证明。
describe('组 6c · D1 残留（周族）', () => {
  it('D1r-a 上上个周三买菜30 → date_raw=\'\' 且金额 3000（不是裸「周三」）', () => {
    const e = one('上上个周三买菜30');
    expect(e.date_raw).toBe('');
    expect(e.date_raw).not.toBe('周三');
    expect(e.amount_cents).toBe(3000);
  });

  it('D1r-b 上上个周日 → date_raw=\'\'（不是裸「周日」）', () => {
    const e = one('上上个周日买菜30');
    expect(e.date_raw).toBe('');
    expect(e.date_raw).not.toBe('周日');
    expect(e.amount_cents).toBe(3000);
  });

  it('D1r-c 上个周日 → date_raw=\'\'（不是裸「周日」；后端本会跳过落今天，不许端侧截成周日）', () => {
    const e = one('上个周日买菜30');
    expect(e.date_raw).toBe('');
    expect(e.date_raw).not.toBe('周日');
    expect(e.amount_cents).toBe(3000);
  });

  it('D1r-d 反向护栏：上周三 → \'上周三\'（词表内可解词不得误杀）', () => {
    const e = one('上周三买菜30');
    expect(e.date_raw).toBe('上周三');
    expect(e.amount_cents).toBe(3000);
  });

  it('D1r-e 反向护栏：上个星期天 → \'上个星期天\'（词表内可解词不得误杀）', () => {
    const e = one('上个星期天买菜30');
    expect(e.date_raw).toBe('上个星期天');
    expect(e.amount_cents).toBe(3000);
  });
});

// A7（R1a 期间采纳，06 §9 待确认表）：把 §3.4-B「族 × 字」穷举的**代表例**并入长期自测。
// 为什么只放代表例：缺陷形态是「排除集某族漏一个字」这类**组合漏配**（D1 抓到的就是
// `上上个星期N` 被截成 `上个星期N`、`上上个周三` 被截成裸 `周三`），穷举 56 条挂在单测里维护成本高，
// 但每族各留几条 + 反向护栏，足以在有人动 `DATE_EXCLUDE_RES` / `DATE_RE` 时立刻红。
// 纪律：本组**只加测试不改规则**（R2 已收口，规则口径改动须另开卡）。
describe('组 6d · A7 族×字代表例（排除集不得漏族 / 可解词不得误杀）', () => {
  it('A7-1 上上个礼拜二 → date_raw=\'\'（礼拜族 + 二）', () => {
    expect(extractDateRaw('上上个礼拜二')).toBe('');
    // 顺带锁金额：时间词里的「二」必须被挖掉，不许串成 200 分
    expect(one('上上个礼拜二买菜30').amount_cents).toBe(3000);
  });

  it('A7-2 上上个星期日 → date_raw=\'\'（星期族 + 日）', () => {
    expect(extractDateRaw('上上个星期日')).toBe('');
  });

  it('A7-3 上上个周天 → date_raw=\'\'（周族 + 天，天不是「日子」而是「星期天」）', () => {
    expect(extractDateRaw('上上个周天')).toBe('');
  });

  it('A7-4 上上个星期四 → date_raw=\'\'（星期族 + 四）', () => {
    expect(extractDateRaw('上上个星期四')).toBe('');
  });

  it('A7-5 上上个星期六 → date_raw=\'\'（星期族 + 六）', () => {
    expect(extractDateRaw('上上个星期六')).toBe('');
  });

  it('A7-6 上个周一 → date_raw=\'\'（表外「上个周N」，后端会落今天，端侧不许截成裸「周一」）', () => {
    expect(extractDateRaw('上个周一')).toBe('');
    expect(extractDateRaw('上个周一')).not.toBe('周一');
  });

  it('A7-7 上个周天 → date_raw=\'\'（同上，天字形）', () => {
    expect(extractDateRaw('上个周天')).toBe('');
    expect(extractDateRaw('上个周天')).not.toBe('周天');
  });

  it('A7-8 上个礼拜三 → date_raw=\'\'（表外「上个礼拜N」，A6 待后端批次；宁可空不猜）', () => {
    expect(extractDateRaw('上个礼拜三')).toBe('');
  });

  it('A7-9 上一个星期 → date_raw=\'\'（表外说法；不许截出「星期X」残片）', () => {
    expect(extractDateRaw('上一个星期')).toBe('');
  });

  it('A7-10 反向护栏：上周日 → \'上周日\'（词表内可解词）', () => {
    expect(extractDateRaw('上周日')).toBe('上周日');
    expect(one('上周日买菜30').date_raw).toBe('上周日');
  });

  it('A7-11 反向护栏：上礼拜二 → \'上礼拜二\'', () => {
    expect(extractDateRaw('上礼拜二')).toBe('上礼拜二');
  });

  it('A7-12 反向护栏：上个星期二 → \'上个星期二\'（「上个星期N」是词表内可解词，排除集只排「上个周N」）', () => {
    expect(extractDateRaw('上个星期二')).toBe('上个星期二');
    expect(one('上个星期二买菜30').date_raw).toBe('上个星期二');
  });
});

describe('附 · 小件直测（单个函数的边界，供实现自证）', () => {
  it('splitClauses：强分隔 6 种 + 弱连接词 + 数字串内部不切', () => {
    expect(splitClauses('打车18，奶茶15')).toEqual(['打车18', '奶茶15']);
    expect(splitClauses('打车18,奶茶15;早饭12。地铁3、水果8')).toEqual([
      '打车18', '奶茶15', '早饭12', '地铁3', '水果8',
    ]);
    expect(splitClauses('早饭12还有打车18另外奶茶15外加地铁3再加水果8然后房租3000顺便水费200')).toHaveLength(7);
    expect(splitClauses('一千二')).toEqual(['一千二']); // 数字串内部绝不切
    expect(splitClauses('   ')).toEqual([]);
  });

  it('extractDateRaw：可解词照抄 + 排除集命中即空串', () => {
    expect(extractDateRaw('今天午饭35')).toBe('今天');
    expect(extractDateRaw('大前天买菜30')).toBe('大前天');
    expect(extractDateRaw('上周三打车18')).toBe('上周三');
    expect(extractDateRaw('上个星期三打车18')).toBe('上个星期三');
    expect(extractDateRaw('三天前买菜30')).toBe('三天前');
    expect(extractDateRaw('上个月5号交房租')).toBe('上个月5号');
    expect(extractDateRaw('月底交房租')).toBe('月底');
    // 排除集（优先判定，命中即空串）
    expect(extractDateRaw('上上周三买菜30')).toBe('');
    expect(extractDateRaw('上上礼拜一交房租')).toBe('');
    expect(extractDateRaw('前个星期天买菜30')).toBe('');
    expect(extractDateRaw('礼拜六买菜30')).toBe('');
    expect(extractDateRaw('5号交房租')).toBe('');
    expect(extractDateRaw('前几天买菜30')).toBe('');
    expect(extractDateRaw('过两天交房租')).toBe('');
    expect(extractDateRaw('前阵子买菜30')).toBe('');
    // 表外说法按「宁可空不猜」：06 词表无「下周三」，后端只会当「本周三」解 ⇒ 差一周，宁可不写
    expect(extractDateRaw('下周三打车18')).toBe('');
    expect(extractDateRaw('下个星期五买菜30')).toBe('');
  });

  it('extractTimeRaw：时段词与内嵌钟点照抄，日期词不进 time_raw', () => {
    expect(extractTimeRaw('晚上八点吃饭50')).toBe('晚上八点');
    expect(extractTimeRaw('下午三点半喝咖啡20')).toBe('下午三点半');
    expect(extractTimeRaw('7点20打车18')).toBe('7点20');
    expect(extractTimeRaw('早上买菜30')).toBe('早上');
    expect(extractTimeRaw('昨天打车18')).toBe('');
    expect(extractTimeRaw('11月物业费二百')).toBe('');
  });

  it('classify：沿用既有 9 段关键词链，salary 仅在收入方向生效', () => {
    expect(classify('午饭35')).toBe('food');
    expect(classify('打车18')).toBe('transport');
    expect(classify('买菜30')).toBe('shopping'); // 「买」在购物段，先于 edu/medical（既有链顺序，不改）
    expect(classify('交房租3000')).toBe('home');
    expect(classify('看电影40')).toBe('fun');
    expect(classify('看病50')).toBe('medical');
    expect(classify('培训费60')).toBe('edu');
    expect(classify('送礼200')).toBe('social');
    expect(classify('工资8000', 'income')).toBe('salary');
    expect(classify('工资8000', 'expense')).toBe('other'); // 支出方向不落 salary（既有规则）
    expect(classify('别的东西10')).toBe('other');
  });

  it('借字歧义：命中「借 + 我」且无「给/到」→ 整句 clarify + direction=null + 金额照填', () => {
    const r = parse('他借了我500');
    expect(r.intent).toBe('clarify');
    expect(r.entries[0].direction).toBeNull();
    expect(r.entries[0].amount_cents).toBe(50000);
    // 有「给」→ 不算歧义，照常记
    expect(parse('我给他500').entries[0].direction).toBe('expense');
  });
});
