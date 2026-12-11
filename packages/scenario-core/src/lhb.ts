// 龙虎榜（纯 TS）—— data.dragon 的解析与口径。
//
// 🔴 这个模块唯一的硬口径是 **同一天的多条上榜记录不可相加**：
//    交易所对同一只票可能因为「日涨幅偏离 7%」「连续三日累计偏离 20%」等不同原因各出一次榜，
//    每次的净买额是**独立统计口径**，加起来会凭空放大数倍。所以这里：
//      - records 原样保留每一条（带 reason）；
//      - summary 按条列出，并显式写「不可相加」；
//      - 只有**营业部席位**做聚合（同一席位同一天的多条明细先按 date+name+reason 去重，
//        否则买入榜和卖出榜各出现一次，会把同一笔成交算两遍）。
//
// 数据源：腾讯自选股 `fund lhb`（`westock fund lhb <codes> [--date|--start --end]`）。

export interface LhbRecord {
  /** 上榜日 YYYY-MM-DD */
  date: string;
  code: string;
  name: string;
  /** 榜单净买入（元） */
  netBuyYuan: number;
  totalBuyYuan: number | null;
  totalSellYuan: number | null;
  /** 上榜原因（每条记录一个） */
  reason: string;
  close: number | null;
}

export interface LhbSeat {
  date: string;
  /** 营业部名称（「机构专用」「深股通专用」也是席位名） */
  name: string;
  buyYuan: number;
  sellYuan: number;
  rank: number | null;
  /** 买入营业部排行榜 / 卖出营业部排行榜 */
  rankType: string;
  reason: string;
  hotMoneyTags: string | null;
}

export interface LhbParse {
  /** 上游明确说「未上龙虎榜」 */
  empty: boolean;
  records: LhbRecord[];
  seats: LhbSeat[];
  /** 上游声明的上榜记录条数（没有就是 null） */
  declaredCount: number | null;
}

export interface SeatAggregate {
  name: string;
  buyYi: number;
  sellYi: number;
  netYi: number;
  appearances: number;
  hotMoneyTags: string[];
}

function splitRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const body = inner.endsWith('|') ? inner.slice(0, -1) : inner;
  return body.split('|').map((c) => c.trim());
}

function num(v: string): number | null {
  const s = String(v ?? '').trim();
  if (s.length === 0) return null;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function toYi(yuan: number): number {
  return Math.round((yuan / 1e8) * 100) / 100;
}

interface TableBlock {
  header: string[];
  rows: string[][];
}

/** 按顺序切出 Markdown 表格块（表头 + 数据行），跳过分隔行 */
function tableBlocks(markdown: string): TableBlock[] {
  const lines = String(markdown ?? '').split('\n');
  const blocks: TableBlock[] = [];
  let current: TableBlock | null = null;
  for (const line of lines) {
    if (!line.trim().startsWith('|')) {
      current = null;
      continue;
    }
    if (/^\|[\s:|-]+\|?$/.test(line.trim())) continue;
    const cells = splitRow(line);
    if (!current) {
      current = { header: cells, rows: [] };
      blocks.push(current);
      continue;
    }
    current.rows.push(cells);
  }
  return blocks;
}

function getter(header: string[]): (row: string[], key: string) => string {
  const idx = new Map<string, number>();
  header.forEach((h, i) => idx.set(h, i));
  return (row, key) => {
    const i = idx.get(key);
    return i === undefined ? '' : (row[i] ?? '');
  };
}

/**
 * 解析 `westock fund lhb` 输出（当日模式与区间模式的表头不同，这里按表头名取值）。
 * 当日模式：`date|code|name|NetBuy|Reason|TotalBuy|TotalSell|changePct|closePrice`
 * 区间模式：`date|name|NetBuy|Reason|TotalBuy|TotalSell|changePct|closePrice|symbol`
 * 席位明细：`date|Buy|HotMoneyTags|Name|Rank|RankType|Reason|Sell|symbol`
 */
export function parseWestockLhb(markdown: string): LhbParse {
  const text = String(markdown ?? '');
  const empty = /未上龙虎榜/.test(text);
  const declared = /共\s*(\d+)\s*条上榜记录/.exec(text);
  const records: LhbRecord[] = [];
  const seats: LhbSeat[] = [];
  const seatKeys = new Set<string>();

  for (const block of tableBlocks(text)) {
    const get = getter(block.header);
    const isSeatTable = block.header.includes('RankType');
    if (isSeatTable) {
      for (const row of block.rows) {
        const date = get(row, 'date');
        const name = get(row, 'Name');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || name.length === 0) continue;
        const reason = get(row, 'Reason');
        // 同一席位同一原因会在买入榜/卖出榜各出现一次 → 去重，否则聚合时双算
        const key = `${date}|${name}|${reason}`;
        if (seatKeys.has(key)) continue;
        seatKeys.add(key);
        const rank = num(get(row, 'Rank'));
        seats.push({
          date,
          name,
          buyYuan: num(get(row, 'Buy')) ?? 0,
          sellYuan: num(get(row, 'Sell')) ?? 0,
          rank: rank === null ? null : Math.round(rank),
          rankType: get(row, 'RankType'),
          reason,
          hotMoneyTags: get(row, 'HotMoneyTags').length > 0 ? get(row, 'HotMoneyTags') : null,
        });
      }
      continue;
    }

    if (!block.header.includes('NetBuy')) continue;
    for (const row of block.rows) {
      const date = get(row, 'date');
      const net = num(get(row, 'NetBuy'));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || net === null) continue;
      const code = get(row, 'code') || get(row, 'symbol');
      const close = num(get(row, 'closePrice'));
      records.push({
        date,
        code,
        name: get(row, 'name'),
        netBuyYuan: net,
        totalBuyYuan: num(get(row, 'TotalBuy')),
        totalSellYuan: num(get(row, 'TotalSell')),
        reason: get(row, 'Reason'),
        close: close === null ? null : close,
      });
    }
  }

  return {
    empty,
    records,
    seats,
    declaredCount: declared ? Number(declared[1]) : null,
  };
}

/** 席位聚合（**只在这里做求和**，且输入已按 date+name+reason 去重） */
export function aggregateSeats(seats: LhbSeat[]): SeatAggregate[] {
  const raw = new Map<string, { buy: number; sell: number; count: number; tags: Set<string> }>();
  for (const s of seats) {
    const cur = raw.get(s.name) ?? { buy: 0, sell: 0, count: 0, tags: new Set<string>() };
    cur.buy += s.buyYuan;
    cur.sell += s.sellYuan;
    cur.count += 1;
    if (s.hotMoneyTags) cur.tags.add(s.hotMoneyTags);
    raw.set(s.name, cur);
  }
  const out: SeatAggregate[] = [];
  for (const [name, agg] of raw) {
    out.push({
      name,
      buyYi: toYi(agg.buy),
      sellYi: toYi(agg.sell),
      netYi: toYi(agg.buy - agg.sell),
      appearances: agg.count,
      hotMoneyTags: [...agg.tags],
    });
  }
  return out.sort((a, b) => b.buyYi - a.buyYi);
}

/** 给人看的一行摘要（UI 与冒烟共用） */
export function formatLhbSummary(code: string, parse: LhbParse): string {
  const name = parse.records[0]?.name ?? '';
  const head = name ? `${name}（${code}）` : code;
  if (parse.empty || parse.records.length === 0) {
    return `${head} 在查询区间内未上龙虎榜`;
  }
  const lines = [`${head} · ${parse.records.length} 条上榜记录（同日多原因不可相加）`];
  const byDate = [...parse.records].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  for (const r of byDate.slice(0, 5)) {
    lines.push(`- ${r.date} 净买 ${r.netBuyYuan >= 0 ? '+' : ''}${toYi(r.netBuyYuan)} 亿 · ${r.reason}`);
  }
  const agg = aggregateSeats(parse.seats);
  const topBuy = agg.filter((a) => a.buyYi > 0).slice(0, 3);
  if (topBuy.length > 0) {
    lines.push(`席位买入前列：${topBuy.map((a) => `${a.name} ${a.buyYi} 亿`).join(' / ')}`);
  }
  const topSell = [...agg].sort((a, b) => b.netYi - a.netYi).slice(-2).filter((a) => a.netYi < 0);
  if (topSell.length > 0) {
    lines.push(`席位净卖前列：${topSell.map((a) => `${a.name} ${a.netYi} 亿`).join(' / ')}`);
  }
  return lines.join('\n');
}
