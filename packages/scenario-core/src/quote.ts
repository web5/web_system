// 行情快照（纯 TS，零依赖）—— data.quote 的解析与口径层。
//
// 两个来源，都是**腾讯同一口径**，不是混源（skill `橙子量化` 12 §九：CLI 与 MCP 同源、数值一致）：
//   - `qt-gtimg`    ：https://qt.gtimg.cn 文本快照（GBK，`~` 分隔）。字段索引与
//                     web_system `servers/content-hub/.../institution.service.ts#tencentQuote` 完全一致，
//                     避免同一份数据两处各解一遍然后慢慢漂移。
//   - `westock-cli` ：本机 `/Users/geekwen/.local/bin/westock quote <codes>` 的 Markdown 表，
//                     多出 52 周高低、5/10/20/60 日涨幅等 gtimg 没有的字段。
//
// 🔴 单位口径（踩过就会错）：
//   - 成交量统一「手」；成交额统一换算成「亿元」（gtimg 给万元、westock 给元）；
//   - 市值统一「亿元」；
//   - 涨跌幅统一「%」，不做小数化（-0.06 表示 -0.06%）；
//   - `tradeDate` 是**行情所属交易日**，`asOf` 是**取数时刻**，两者必须分别透出（数据时效是硬要求 R6）。

export type QuoteSource = 'qt-gtimg' | 'westock-cli';

export const QUOTE_SOURCE_LABEL: Record<QuoteSource, string> = {
  'qt-gtimg': '腾讯行情(qt.gtimg.cn)',
  'westock-cli': '腾讯自选股(westock)',
};

export interface QuoteSnapshot {
  code: string;
  name: string;
  price: number | null;
  prevClose: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  change: number | null;
  changePct: number | null;
  /** 成交量（手） */
  volume: number | null;
  /** 成交额（亿元） */
  amountYi: number | null;
  turnoverRate: number | null;
  volumeRatio: number | null;
  peTtm: number | null;
  peFwd: number | null;
  pb: number | null;
  /** 总市值（亿元） */
  totalMarketCapYi: number | null;
  /** 流通市值（亿元） */
  floatMarketCapYi: number | null;
  high52w: number | null;
  low52w: number | null;
  chg5d: number | null;
  chg10d: number | null;
  chg20d: number | null;
  chg60d: number | null;
  /** 行情所属交易日 YYYY-MM-DD */
  tradeDate: string | null;
  source: QuoteSource;
}

/** 单次最多查多少只（批量是为了省调用，不是为了把主进程拖死） */
export const MAX_QUOTE_CODES = 20;

/** 六位数字 + 市场前缀，或 600309.SH 这类写法 */
const CODE_RE = /^(?:(sh|sz|bj)|([0-9]{6})(?:\.(sh|sz|bj))?|([0-9]{6}))$/i;

/**
 * 代码归一化成 `sh600309` 形态。
 * 规则与 web_system `institution.service.ts#toF10Code` 一致（含北交所 920 段优先于 9→沪）：
 *   6/9/5 → sh；0/3/2 → sz；920/8/4 → bj。
 * 🔴 显式前缀优先：`sh000001` 是上证指数，`000001` 是平安银行（sz）。指数必须写前缀。
 */
export function normalizeQuoteCode(raw: string): string | null {
  const input = String(raw ?? '').trim();
  if (!input) return null;

  const withPrefix = /^(sh|sz|bj)([0-9]{6})$/i.exec(input);
  if (withPrefix) return `${withPrefix[1].toLowerCase()}${withPrefix[2]}`;

  const withSuffix = /^([0-9]{6})\.(sh|sz|bj)$/i.exec(input);
  if (withSuffix) return `${withSuffix[2].toLowerCase()}${withSuffix[1]}`;

  if (!CODE_RE.test(input)) return null;
  const digits = input.replace(/\D/g, '');
  if (digits.length !== 6) return null;
  let market: 'sh' | 'sz' | 'bj';
  if (/^(920|8|4)/.test(digits)) market = 'bj';
  else if (/^(6|9|5)/.test(digits)) market = 'sh';
  else market = 'sz';
  return `${market}${digits}`;
}

/** 批量解析：去重、保序、最多 MAX_QUOTE_CODES 个；非法项单独返回 */
export function parseQuoteCodes(raw: string | string[]): { codes: string[]; invalid: string[] } {
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,，、]+/);
  const codes: string[] = [];
  const invalid: string[] = [];
  for (const item of list) {
    const t = String(item ?? '').trim();
    if (!t) continue;
    const code = normalizeQuoteCode(t);
    if (!code) {
      invalid.push(t);
      continue;
    }
    if (!codes.includes(code)) codes.push(code);
  }
  return { codes: codes.slice(0, MAX_QUOTE_CODES), invalid };
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

function round2(n: number | null): number | null {
  return n === null ? null : Math.round(n * 100) / 100;
}

/** gtimg 的成交额单位是万元 → 亿元 */
function wanToYi(v: unknown): number | null {
  const n = num(v);
  return n === null ? null : round2(n / 1e4);
}

/** westock 的成交额单位是元 → 亿元 */
function yuanToYi(v: unknown): number | null {
  const n = num(v);
  return n === null ? null : round2(n / 1e8);
}

/** `20261210153558` → `2026-12-10`；`2026-12-10` 原样；其它返回 null */
export function parseTradeDate(raw: string | undefined | null): string | null {
  const s = String(raw ?? '').trim();
  if (/^\d{8}/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return null;
}

/**
 * gtimg 文本报文 → 快照。
 * 报文形如 `v_sh600309="1~万华化学~600309~69.90~...";`，多只标的按行并列。
 * 字段索引来自 content-hub 的既有实现（同一份数据不许两种解法）。
 */
export function parseGtimgQuotes(text: string): QuoteSnapshot[] {
  const out: QuoteSnapshot[] = [];
  const lines = String(text ?? '').split(/\n+/);
  for (const line of lines) {
    const m = /^v_([a-z]{2}\d{6})="(.*)"\s*;?\s*$/.exec(line.trim());
    if (!m) continue;
    const fields = m[2].split('~');
    if (fields.length < 50) continue;
    const name = fields[1];
    if (!name) continue;
    out.push({
      code: m[1],
      name,
      price: num(fields[3]),
      prevClose: num(fields[4]),
      open: num(fields[5]),
      volume: num(fields[6]),
      change: num(fields[31]),
      changePct: num(fields[32]),
      high: num(fields[33]),
      low: num(fields[34]),
      amountYi: wanToYi(fields[37]),
      turnoverRate: num(fields[38]),
      peTtm: num(fields[39]),
      volumeRatio: num(fields[49]),
      peFwd: num(fields[52]),
      pb: num(fields[46]),
      totalMarketCapYi: round2(num(fields[45])),
      floatMarketCapYi: round2(num(fields[44])),
      high52w: null,
      low52w: null,
      chg5d: null,
      chg10d: null,
      chg20d: null,
      chg60d: null,
      tradeDate: parseTradeDate(fields[30]),
      source: 'qt-gtimg',
    });
  }
  return out;
}

/** Markdown 表的一行拆成单元格（去掉首尾的 |） */
function splitRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const body = inner.endsWith('|') ? inner.slice(0, -1) : inner;
  return body.split('|').map((c) => c.trim());
}

/**
 * westock CLI 的 Markdown 表 → 快照。
 * 🔴 按**表头名**取值而不是按下标：CLI 加过列（price_currency 就是后来加的），
 *    按下标写死会在某次升级后静默错位 —— 那种错误读起来完全正常，最危险。
 */
export function parseWestockTable(markdown: string): QuoteSnapshot[] {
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
  if (!idx.has('code') || !idx.has('price')) return [];

  const out: QuoteSnapshot[] = [];
  for (const line of lines) {
    // 跳过表头与分隔线（---|---）
    if (line === lines[0] || /^\|[\s:|-]+\|?$/.test(line)) continue;
    const row = splitRow(line);
    if (row.length < header.length - 2) continue;
    const code = get(row, 'code').toLowerCase();
    if (!/^[a-z]{2}\d{6}$/.test(code)) continue;
    const name = get(row, 'name');
    if (!name) continue;
    out.push({
      code,
      name,
      price: num(get(row, 'price')),
      prevClose: num(get(row, 'prev_close')),
      open: num(get(row, 'open')),
      high: num(get(row, 'high')),
      low: num(get(row, 'low')),
      change: num(get(row, 'change')),
      changePct: num(get(row, 'change_percent')),
      volume: num(get(row, 'volume')),
      amountYi: yuanToYi(get(row, 'amount')),
      turnoverRate: num(get(row, 'turnover_rate')),
      volumeRatio: num(get(row, 'volume_ratio')),
      peTtm: num(get(row, 'pe_ratio')),
      peFwd: num(get(row, 'pe_fwd')),
      pb: num(get(row, 'pb_ratio')),
      // 🔴 westock 的市值字段是**元**（实测 218819999999.99997），必须换算成亿元；
      //    此前误按「已是亿元」处理，界面上会出现「2188200000000 亿」
      totalMarketCapYi: yuanToYi(get(row, 'total_market_cap')),
      floatMarketCapYi: yuanToYi(get(row, 'circulating_market_cap')),
      high52w: num(get(row, 'high_52week')),
      low52w: num(get(row, 'low_52week')),
      chg5d: num(get(row, 'chg_5d')),
      chg10d: num(get(row, 'chg_10d')),
      chg20d: num(get(row, 'chg_20d')),
      chg60d: num(get(row, 'chg_60d')),
      tradeDate: parseTradeDate(get(row, 'time')),
      source: 'westock-cli',
    });
  }
  return out;
}

/**
 * 数据是否「不是今天」。
 * 只做日期级判定（不做分时）：收盘后当天数据也算当日；跨日一律标 stale，由 UI 显式提示。
 */
export function isQuoteStale(quote: Pick<QuoteSnapshot, 'tradeDate'>, todayIso?: string): boolean {
  if (!quote.tradeDate) return true;
  const today = (todayIso ?? new Date().toISOString()).slice(0, 10);
  return quote.tradeDate !== today;
}

/** 行情的一行可读摘要（UI 与冒烟共用，避免两处各拼一遍字符串） */
export function formatQuoteLine(quote: QuoteSnapshot): string {
  const price = quote.price === null ? '—' : quote.price.toFixed(2);
  const pct = quote.changePct === null ? '—' : `${quote.changePct > 0 ? '+' : ''}${quote.changePct.toFixed(2)}%`;
  const parts = [`${quote.name}（${quote.code}）`, `${price}`, pct];
  if (quote.turnoverRate !== null) parts.push(`换手 ${quote.turnoverRate.toFixed(2)}%`);
  if (quote.volumeRatio !== null) parts.push(`量比 ${quote.volumeRatio.toFixed(2)}`);
  if (quote.peTtm !== null) parts.push(`PE(TTM) ${quote.peTtm.toFixed(2)}`);
  if (quote.pb !== null && quote.pb > 0) parts.push(`PB ${quote.pb.toFixed(2)}`);
  if (quote.totalMarketCapYi !== null) parts.push(`总市值 ${quote.totalMarketCapYi.toFixed(0)} 亿`);
  return parts.join(' · ');
}
