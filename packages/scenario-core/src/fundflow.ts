// 主力资金流（纯 TS）—— data.fundflow 的解析、多周期累计与「13 关卡」判定。
//
// 口径来自 skill `橙子量化` / `references/13-main-capital-flow.md`（★ 硬性前置关卡）：
//   - 数据源：腾讯自选股 `data_fund_flow`（CLI 等价 `westock fund flow <code> --start --end`）；
//   - 单日资金流无意义，必须看 **3/5/10/20 日累计**；
//   - 单位一律**元**，对外统一换算成**亿元**（÷1e8）；
//   - 判定两级：先一票否决（S3<0 / S5<0 / S20<0 且 S3>0），再按 Acc=A3/A20 分级 A/B/C/D。
//
// 🔴 这里的「关卡结论」是**把文档规则算出来给人看**，不是投资建议；UI 必须原样展示理由。

export interface FundFlowDay {
  /** 交易日 YYYY-MM-DD */
  date: string;
  /** 主力净流入（元）。腾讯口径 = 超大单 + 大单 */
  mainNetFlow: number;
  jumboNetFlow: number | null;
  blockNetFlow: number | null;
  midNetFlow: number | null;
  smallNetFlow: number | null;
  /** 当日收盘价（元） */
  close: number | null;
}

export interface FlowWindowStat {
  /** 周期（交易日） */
  window: 3 | 5 | 10 | 20;
  /** 累计净流入（亿元） */
  sumYi: number;
  /** 日均（亿元） */
  avgYi: number;
}

export type FlowGrade = 'A' | 'B' | 'C' | 'D';

export interface FlowGate {
  /** 是否通过一票否决（false = 不推荐，无论其他维度多好） */
  passed: boolean;
  /** 否决原因（人话） */
  veto: string[];
  /** 趋势等级；数据不足或未通过否决时为 null */
  grade: FlowGrade | null;
  gradeLabel: string | null;
  /** 一句话结论 */
  conclusion: string;
}

export interface FundFlowResult {
  stats: FlowWindowStat[];
  /** A3/A20；A20 为 0 或数据不足时为 null（不编造） */
  acc: number | null;
  gate: FlowGate;
  /** 参与计算的有效交易日天数 */
  days: number;
  /** 数据不足 20 日时的说明 */
  warnings: string[];
}

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (s.length === 0) return null;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function splitRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const body = inner.endsWith('|') ? inner.slice(0, -1) : inner;
  return body.split('|').map((c) => c.trim());
}

/**
 * westock `fund flow` 的 Markdown 表 → 日序列（按日期升序）。
 * 与行情解析同一套做法：**按表头名取值**，CLI 增删列不会静默错位。
 */
export function parseWestockFundFlow(markdown: string): FundFlowDay[] {
  const lines = String(markdown ?? '')
    .split('\n')
    .filter((l) => l.trim().startsWith('|'));
  if (lines.length < 3) return [];

  const header = splitRow(lines[0]);
  const idx = new Map<string, number>();
  header.forEach((h, i) => idx.set(h, i));
  const get = (row: string[], key: string): string => {
    const i = idx.get(key);
    return i === undefined ? '' : (row[i] ?? '');
  };
  if (!idx.has('date') || !idx.has('MainNetFlow')) return [];

  const rows: FundFlowDay[] = [];
  for (const line of lines) {
    if (line === lines[0] || /^\|[\s:|-]+\|?$/.test(line)) continue;
    const cells = splitRow(line);
    if (cells.length < header.length - 2) continue;
    const date = get(cells, 'date') || get(cells, 'EndDate');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const main = num(get(cells, 'MainNetFlow'));
    if (main === null) continue;
    rows.push({
      date,
      mainNetFlow: main,
      jumboNetFlow: num(get(cells, 'JumboNetFlow')),
      blockNetFlow: num(get(cells, 'BlockNetFlow')),
      midNetFlow: num(get(cells, 'MidNetFlow')),
      smallNetFlow: num(get(cells, 'SmallNetFlow')),
      close: num(get(cells, 'ClosePrice')),
    });
  }
  // 升序（CLI 本身也是升序，但别依赖它的顺序）
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return rows;
}

function toYi(yuan: number): number {
  return Math.round((yuan / 1e8) * 100) / 100;
}

const WINDOWS = [3, 5, 10, 20] as const;

/**
 * 多周期累计（最近 N 个交易日的**主力净流入之和**，单位亿元）。
 * 天数不够时按实际天数算并在 warnings 里说明 —— 不拿更早的数据凑。
 */
export function computeFlowStats(days: FundFlowDay[]): { stats: FlowWindowStat[]; warnings: string[] } {
  const warnings: string[] = [];
  const stats: FlowWindowStat[] = [];
  for (const w of WINDOWS) {
    const slice = days.slice(-w);
    const sumYuan = slice.reduce((s, d) => s + d.mainNetFlow, 0);
    stats.push({
      window: w,
      sumYi: toYi(sumYuan),
      avgYi: slice.length > 0 ? toYi(sumYuan / slice.length) : 0,
    });
    if (slice.length < w) {
      warnings.push(`只有 ${slice.length} 个交易日，${w} 日累计按实际天数计算（不足 ${w} 日）`);
    }
  }
  return { stats, warnings };
}

const GRADE_LABEL: Record<FlowGrade, string> = {
  A: 'A · 强势吸筹',
  B: 'B · 温和吸筹',
  C: 'C · 减速流入',
  D: 'D · 长短背离',
};

/**
 * 13 关卡判定（文档两级规则的原样实现）。
 * 输入需按日期升序；内部只看最近 20 个交易日。
 */
export function evaluateFlowGate(days: FundFlowDay[]): FundFlowResult {
  const { stats, warnings } = computeFlowStats(days);
  const byWindow = new Map(stats.map((s) => [s.window, s]));
  const s3 = byWindow.get(3)?.sumYi ?? 0;
  const s5 = byWindow.get(5)?.sumYi ?? 0;
  const s10 = byWindow.get(10)?.sumYi ?? 0;
  const s20 = byWindow.get(20)?.sumYi ?? 0;

  const a3 = byWindow.get(3)?.avgYi ?? 0;
  const a20 = byWindow.get(20)?.avgYi ?? 0;
  const acc = a20 === 0 ? null : Math.round((a3 / a20) * 100) / 100;

  const usable = days.slice(-20);
  const daysCount = usable.length;

  if (daysCount < 20) {
    return {
      stats,
      acc,
      gate: {
        passed: false,
        veto: [`只有 ${daysCount} 个交易日数据，不足 20 日，关卡无法判定`],
        grade: null,
        gradeLabel: null,
        conclusion: '数据不足：拉长 --start 日期后重算（至少 20 个交易日）',
      },
      days: daysCount,
      warnings,
    };
  }

  // 第一级：一票否决
  const veto: string[] = [];
  if (s3 < 0) veto.push(`S3=${s3.toFixed(2)} 亿 < 0（近 3 日主力净流出，资金正在撤离）`);
  if (s5 < 0) veto.push(`S5=${s5.toFixed(2)} 亿 < 0（近 5 日净流出，不是短期扰动）`);
  if (s20 < 0 && s3 > 0) veto.push(`S20=${s20.toFixed(2)} 亿 < 0 且 S3>0（20 日持续失血、仅近日回流，反弹非反转）`);

  if (veto.length > 0) {
    return {
      stats,
      acc,
      gate: {
        passed: false,
        veto,
        grade: null,
        gradeLabel: null,
        conclusion: `不推荐：主力资金未过 13 关卡（${veto.length} 条否决）`,
      },
      days: daysCount,
      warnings,
    };
  }

  // 第二级：分级
  const allPositive = s3 > 0 && s5 > 0 && s10 > 0 && s20 > 0;
  let grade: FlowGrade | null = null;
  let conclusion = '';
  if (allPositive && acc !== null) {
    if (acc >= 1.5) {
      grade = 'A';
      conclusion = `可通过：四周期全正且 Acc=${acc}≥1.5（短期强度显著高于长期）`;
    } else if (acc >= 0.5) {
      grade = 'B';
      conclusion = `可通过：四周期全正，Acc=${acc} 在 0.5–1.5（仓位不加码）`;
    } else {
      grade = 'C';
      conclusion = `观察：四周期全正但 Acc=${acc}<0.5（资金减速，等重新加速）`;
    }
  } else if (s3 > 0 && s5 > 0 && (s10 < 0 || s20 < 0)) {
    grade = 'D';
    conclusion = '不推荐：S3/S5 为正但 S10/S20 为负（长短背离，先修复中期资金面）';
  } else if (allPositive && acc === null) {
    conclusion = '四周期全正，但 A20=0 无法算 Acc（数据异常，需人工核对）';
  } else {
    conclusion = `未命中 A/B/C/D 任一档（S3=${s3} / S5=${s5} / S10=${s10} / S20=${s20}）`;
  }

  return {
    stats,
    acc,
    gate: {
      passed: grade === 'A' || grade === 'B',
      veto: [],
      grade,
      gradeLabel: grade ? GRADE_LABEL[grade] : null,
      conclusion,
    },
    days: daysCount,
    warnings,
  };
}

/** 给人看的一行摘要（UI 与冒烟共用） */
export function formatFundFlowSummary(code: string, name: string | null, r: FundFlowResult): string {
  const s = new Map(r.stats.map((x) => [x.window, x]));
  const fmt = (w: 3 | 5 | 10 | 20): string => {
    const v = s.get(w)?.sumYi ?? 0;
    return `S${w} ${v > 0 ? '+' : ''}${v.toFixed(2)} 亿`;
  };
  const head = `${name ? `${name}（${code}）` : code}`;
  return [
    `${head} · ${r.days} 个交易日`,
    [fmt(3), fmt(5), fmt(10), fmt(20)].join(' · '),
    `Acc ${r.acc === null ? '—' : r.acc}`,
    r.gate.gradeLabel ? `等级 ${r.gate.gradeLabel}` : '',
    r.gate.conclusion,
  ]
    .filter((x) => x.length > 0)
    .join('\n');
}
