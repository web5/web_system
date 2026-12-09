/**
 * ledger-summary.period.spec.ts —— D-2 · summary period 日界（时区桶键）用例
 *
 * 为什么单独一个文件：这条缺陷的核心是 **SQL 表达式的语义**（用哪个时区渲染），
 * 只断言「SQL 里有 occurredAtMs」抓不到 —— 旧写法同样包含这两个列名（所以既有断言照样绿）。
 * 故本文件做两件事：
 *   ① **表达式形状**：必须是 `DATE_ADD('1970-01-01 …', INTERVAL FLOOR((occ+tz)/1000) SECOND)`
 *      + `DATE_FORMAT(…,'%Y-%m-%d')`，且**不含** `FROM_UNIXTIME` / `CONVERT_TZ` / `FROM_DAYS`；
 *   ② **桶键 oracle**：按同一数值语义独立算 5 组时刻的日期，并给出「旧写法会算错」的对照，
 *      证明本用例对回退有判别力。
 *
 * 🔴 为什么不连真库：本单边界不落库、不执行 SQL；真实数据分桶由 rd-tester 第二轮在运行态复跑
 *    （`321` 已给过 `18:47 / 23:47` 窄窗判据）。
 */
import 'reflect-metadata';
import type { Repository } from 'typeorm';
import type { LedgerEntry } from './entities/ledger-entry.entity';
import { LedgerService } from './ledger.service';
import type { LedgerSummaryQueryDto } from './dto/ledger-summary.query.dto';

type QbCall = [string, ...unknown[]];

function makeQb(rawRows: unknown[] = []) {
  const calls: QbCall[] = [];
  const qb: Record<string, unknown> = {
    select(...a: unknown[]) { calls.push(['select', ...a]); return qb; },
    addSelect(...a: unknown[]) { calls.push(['addSelect', ...a]); return qb; },
    where(...a: unknown[]) { calls.push(['where', ...a]); return qb; },
    andWhere(...a: unknown[]) { calls.push(['andWhere', ...a]); return qb; },
    groupBy(...a: unknown[]) { calls.push(['groupBy', ...a]); return qb; },
    orderBy(...a: unknown[]) { calls.push(['orderBy', ...a]); return qb; },
    async getRawMany() { calls.push(['getRawMany']); return rawRows; },
  };
  return { qb, calls };
}

const repoWithQb = (qb: unknown) =>
  ({ createQueryBuilder: jest.fn(() => qb) }) as unknown as Repository<LedgerEntry>;

/** 取出 period 分组的表达式字符串（service 里 select 与 groupBy 用的是同一个） */
async function periodExpr(): Promise<string> {
  const { qb, calls } = makeQb([]);
  const service = new LedgerService(repoWithQb(qb));
  await service.summary(
    { fromMs: 1, toMs: 2, groupBy: 'period', tzOffsetMin: 480 } as LedgerSummaryQueryDto,
    'U-1',
  );
  const groupBy = calls.find((c) => c[0] === 'groupBy');
  expect(groupBy).toBeDefined();
  return String(groupBy![1]);
}

// ═══════════ ① 表达式形状（防回退）═══════════

describe('D-2 · period 桶表达式必须是纯数值换算', () => {
  it('🔴 用 DATE_ADD + FLOOR(epoch 秒) + DATE_FORMAT，且不含 FROM_UNIXTIME', async () => {
    const expr = await periodExpr();

    expect(expr).toContain("DATE_ADD('1970-01-01 00:00:00'");
    expect(expr).toContain('INTERVAL FLOOR((e.occurredAtMs + e.tzOffsetMin * 60000) / 1000) SECOND');
    expect(expr).toContain('DATE_FORMAT(');
    expect(expr).toContain("'%Y-%m-%d'");
    // 这三条是「再走一遍时区」的写法，全部禁
    expect(expr).not.toContain('FROM_UNIXTIME');
    expect(expr).not.toContain('CONVERT_TZ');
    expect(expr).not.toContain('FROM_DAYS');
  });

  it('🔴 桶键必须是字符串日期（不是 DATE 类型，避免 String(r.key) 输出 JS Date 文本）', async () => {
    const { qb, calls } = makeQb([{ key: '2026-12-09', amountCents: '3500', count: '1' }]);
    const service = new LedgerService(repoWithQb(qb));
    const res = await service.summary(
      { fromMs: 1, toMs: 2, groupBy: 'period', tzOffsetMin: 480 } as LedgerSummaryQueryDto,
      'U-1',
    );
    // 表达式最外层必须是 DATE_FORMAT（否则 mysql2 会把它读成 Date 对象）
    const select = calls.find((c) => c[0] === 'select');
    expect(String(select![1]).startsWith('DATE_FORMAT(')).toBe(true);
    expect(res.buckets[0].key).toBe('2026-12-09');
    expect(res.buckets[0].key).not.toMatch(/GMT|Wed |Dec /);
  });
});

// ═══════════ ② 桶键 oracle：5 组时刻 ═══════════

/**
 * 新表达式的 JS 等价实现（独立于 SQL 的 oracle）：
 * `FLOOR((occ + tz*60000)/1000)` 秒 → 加在 1970-01-01 UTC 上 → 取日期。
 * 注意 FLOOR 到秒：毫秒尾数不参与日界判定，故用例数据一律取整分钟。
 */
const expectedDayKey = (occurredAtMs: number, tzOffsetMin: number): string =>
  new Date(occurredAtMs + tzOffsetMin * 60_000).toISOString().slice(0, 10);

/** 旧写法（FROM_UNIXTIME 按会话时区 +08:00 再渲染一次）的等价实现 —— 仅用于证明判别力 */
const buggyDayKeyOnCstServer = (occurredAtMs: number, tzOffsetMin: number): string =>
  new Date(occurredAtMs + tzOffsetMin * 60_000 + 480 * 60_000).toISOString().slice(0, 10);

/** 由「本地墙上时间」反推 occurredAtMs（UTC epoch ms） */
const atLocal = (y: number, mo: number, d: number, h: number, mi: number, tzOffsetMin: number): number =>
  Date.UTC(y, mo - 1, d, h, mi) - tzOffsetMin * 60_000;

describe('D-2 · 本地日界 oracle（tzOffsetMin=+480 / 北京）', () => {
  const TZ = 480;
  const cases: Array<[string, number, string]> = [
    ['本地 19:00（旧写法已错分到次日）', atLocal(2026, 12, 9, 19, 0, TZ), '2026-12-09'],
    ['本地 23:30（跨零点前最后一档）', atLocal(2026, 12, 9, 23, 30, TZ), '2026-12-09'],
    ['本地 09:00（对照：新旧都应正确）', atLocal(2026, 12, 9, 9, 0, TZ), '2026-12-09'],
    ['本地 00:30（跨零点后第一档，不能被拉回前一天）', atLocal(2026, 12, 10, 0, 30, TZ), '2026-12-10'],
  ];

  it.each(cases)('🔴 %s → 桶键 %s', (_label, occurredAtMs, expected) => {
    expect(expectedDayKey(occurredAtMs, TZ)).toBe(expected);
  });

  it('判别力：旧写法把 19:00 / 23:30 算成次日，09:00 与 00:30 不算错', () => {
    expect(buggyDayKeyOnCstServer(atLocal(2026, 12, 9, 19, 0, TZ), TZ)).toBe('2026-12-10');
    expect(buggyDayKeyOnCstServer(atLocal(2026, 12, 9, 23, 30, TZ), TZ)).toBe('2026-12-10');
    expect(buggyDayKeyOnCstServer(atLocal(2026, 12, 9, 9, 0, TZ), TZ)).toBe('2026-12-09');
    expect(buggyDayKeyOnCstServer(atLocal(2026, 12, 10, 0, 30, TZ), TZ)).toBe('2026-12-10');
  });
});

describe('D-2 · 本地日界 oracle（tzOffsetMin=-300 / UTC-5）', () => {
  const TZ = -300;

  it('🔴 本地 22:00（UTC-5）→ 桶键仍是本地当天 2026-12-09', () => {
    const occurredAtMs = atLocal(2026, 12, 9, 22, 0, TZ);
    expect(expectedDayKey(occurredAtMs, TZ)).toBe('2026-12-09');
    // 旧写法在 +08:00 宿主机上会把它算到次日
    expect(buggyDayKeyOnCstServer(occurredAtMs, TZ)).toBe('2026-12-10');
  });

  it('🔴 本地 02:00（UTC-5）→ 桶键 2026-12-10（不能被拉回前一天）', () => {
    const occurredAtMs = atLocal(2026, 12, 10, 2, 0, TZ);
    expect(expectedDayKey(occurredAtMs, TZ)).toBe('2026-12-10');
  });
});
