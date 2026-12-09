/**
 * ledger-entries.service.spec.ts —— 后台记账接口 S2 · service / repository 形状用例（TDD 红→绿）
 *
 * 覆盖 296 §7.5 必测 ⑤「summary 聚合 SQL 形状」+ §7.2/§7.3 的 service 层不变量：
 *   - create：user_id 强制取入参 userId（非请求体）；UNIQUE(user_id,client_id) 幂等（同 clientId 重传返回既有行）
 *   - list：强制 userId + deletedAt IS NULL；rawText 不进 select
 *   - summary：SUM(amountCents)+COUNT(*)、GROUP BY categoryCode / 时段桶、只返回有数据的桶
 *
 * 🔴 用「可链式的 QueryBuilder 假件」记录每次调用的 SQL 片段 —— 类型检查只能保证方法存在，
 *    抓不到 `SUM(amoutCents)` / 漏 `deletedAt IS NULL` 这类**字符串笔误**，必须断言 SQL 形状。
 *
 * 🔴 QueryBuilder 里写的是 **entity 属性名（camelCase）**，由 SnakeNamingStrategy 在生成真实 SQL
 *    时才转 snake_case；故断言按 camelCase 校验，才是 TypeORM 的真实调用形状。
 */
import 'reflect-metadata';
import type { Repository, SelectQueryBuilder } from 'typeorm';
import type { LedgerEntry } from './entities/ledger-entry.entity';
import { LedgerService } from './ledger.service';
import type { CreateLedgerEntryDto } from './dto/create-ledger-entry.dto';
import type { ListEntriesQueryDto } from './dto/list-entries.query.dto';
import type { LedgerSummaryQueryDto } from './dto/ledger-summary.query.dto';
import { LedgerAmountOverflowError, LedgerFieldTooLongError } from './ledger-errors';

const UUID = '9f1c2e7a-3b4d-4f80-9a1e-2c3d4e5f6071';
const TS = 1_796_622_271_000;

type QbCall = [string, ...unknown[]];

/** 可链式 QueryBuilder 假件：记录 SQL 片段，getRawMany/getManyAndCount 返回预置行 */
function makeQb(rawRows: unknown[] = [], count = rawRows.length) {
  const calls: QbCall[] = [];
  const qb: Record<string, unknown> = {
    __calls: calls,
    select(...a: unknown[]) { calls.push(['select', ...a]); return qb; },
    addSelect(...a: unknown[]) { calls.push(['addSelect', ...a]); return qb; },
    where(...a: unknown[]) { calls.push(['where', ...a]); return qb; },
    andWhere(...a: unknown[]) { calls.push(['andWhere', ...a]); return qb; },
    groupBy(...a: unknown[]) { calls.push(['groupBy', ...a]); return qb; },
    orderBy(...a: unknown[]) { calls.push(['orderBy', ...a]); return qb; },
    addOrderBy(...a: unknown[]) { calls.push(['addOrderBy', ...a]); return qb; },
    skip(...a: unknown[]) { calls.push(['skip', ...a]); return qb; },
    take(...a: unknown[]) { calls.push(['take', ...a]); return qb; },
    setParameters(...a: unknown[]) { calls.push(['setParameters', ...a]); return qb; },
    async getRawMany() { calls.push(['getRawMany']); return rawRows; },
    async getManyAndCount() { calls.push(['getManyAndCount']); return [rawRows, count]; },
  };
  return { qb, calls };
}

const callOf = (calls: QbCall[], name: string) => calls.filter((c) => c[0] === name);
const flatSql = (calls: QbCall[]) =>
  calls.map((c) => c.slice(1).map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')).join(' || ');

const createDto = (over: Partial<CreateLedgerEntryDto> = {}): CreateLedgerEntryDto =>
  ({
    clientId: UUID,
    direction: 'expense',
    amountCents: 3500,
    occurredAtMs: TS,
    clientTs: TS,
    categoryCode: 'food',
    tzOffsetMin: 480,
    source: 'manual',
    parsePath: 'rule',
    asrChannel: 'none',
    rawText: '今天午饭 35 元',
    note: '今天午饭',
    modelId: '',
    fallbackUsed: 0,
    agentDefId: 'ledger',
    ...over,
  }) as CreateLedgerEntryDto;

const repoWithQb = (qb: unknown, extra: Record<string, unknown> = {}) =>
  ({
    createQueryBuilder: jest.fn(() => qb),
    findOne: jest.fn(async () => null),
    create: jest.fn((x: unknown) => ({ ...(x as object) })),
    save: jest.fn(async (x: Record<string, unknown>) => ({ id: 42, createdAt: new Date(), ...x })),
    ...extra,
  }) as unknown as Repository<LedgerEntry>;

// ═══════════ create：user_id 归属 + 幂等 ═══════════

describe('S2-create · user_id 强制取 userId、clientId 幂等', () => {
  it('🔴 新 clientId → save 一次，user_id = 入参 userId（不是请求体里的任何字段）', async () => {
    const repo = repoWithQb(makeQb().qb);
    const service = new LedgerService(repo);
    const dto = { ...createDto(), ...({ userId: 'ATTACKER' } as object) } as CreateLedgerEntryDto;
    const res = await service.create(dto, 'REAL-USER-7');

    expect(repo.save).toHaveBeenCalledTimes(1);
    const saved = (repo.save as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
    expect(saved.userId).toBe('REAL-USER-7');
    expect(saved.userId).not.toBe('ATTACKER');
    expect(res.idempotentHit).toBe(false);
    expect(res.clientId).toBe(UUID);
    expect(res.id).toBe(42);
  });

  it('🔴 同 clientId 重传 → 返回既有行 idempotentHit=true，不重复 INSERT', async () => {
    const existing = { id: 7, clientId: UUID, createdAt: new Date('2026-12-08T00:00:00Z') };
    const repo = repoWithQb(makeQb().qb, { findOne: jest.fn(async () => existing) });
    const service = new LedgerService(repo);
    const res = await service.create(createDto(), 'REAL-USER-7');

    expect(repo.findOne).toHaveBeenCalledWith({ where: { userId: 'REAL-USER-7', clientId: UUID } });
    expect(repo.save).not.toHaveBeenCalled();
    expect(res.id).toBe(7);
    expect(res.idempotentHit).toBe(true);
  });

  it('UNIQUE 竞态：save 抛 duplicate → 回读既有行，仍幂等成功', async () => {
    const existing = { id: 9, clientId: UUID, createdAt: new Date() };
    const findOne = jest.fn().mockResolvedValueOnce(null).mockResolvedValue(existing);
    const repo = repoWithQb(makeQb().qb, {
      save: jest.fn(async () => { const e: Error & { code?: string } = new Error('duplicate key'); e.code = 'ER_DUP_ENTRY'; throw e; }),
      findOne,
    });
    const service = new LedgerService(repo);
    const res = await service.create(createDto(), 'U-1');
    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(findOne).toHaveBeenCalledTimes(2); // 前置查 1 次 + 竞态回读 1 次
    expect(res.id).toBe(9);
    expect(res.idempotentHit).toBe(true);
  });

  it('非 duplicate 的 DB 异常照抛（不吞真故障）', async () => {
    const repo = repoWithQb(makeQb().qb, {
      save: jest.fn(async () => { throw new Error('ECONNRESET'); }),
    });
    const service = new LedgerService(repo);
    await expect(service.create(createDto(), 'U-1')).rejects.toThrow('ECONNRESET');
  });

  it('🔴 D-4 数值越界（errno 1264）→ LedgerAmountOverflowError，且文案不透 DB 原文', async () => {
    const overflow = Object.assign(new Error("Out of range value for column 'amount_cents' at row 1"), {
      code: 'ER_WARN_DATA_OUT_OF_RANGE',
      errno: 1264,
      sqlMessage: "Out of range value for column 'amount_cents' at row 1",
    });
    const repo = repoWithQb(makeQb().qb, {
      save: jest.fn(async () => { throw overflow; }),
    });
    const service = new LedgerService(repo);

    let caught: any;
    try {
      await service.create(createDto({ amountCents: 4_294_967_296 }), 'U-1');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(LedgerAmountOverflowError);
    expect(caught.message).not.toContain('Out of range');
    expect(caught.message).not.toContain('amount_cents');
    expect(caught.message).toContain('金额超出可记账范围');
  });

  // `339`：DTO `@MaxLength` 是主防线，本用例锁 service 侧双保险。
  // 注入 errno 1406（模拟 DTO 漏网 / 未来新增直连写路径），断言转业务错误且透出文案脱敏。
  it('🔴 `339` 字符串超长（errno 1406）→ LedgerFieldTooLongError，且文案不透 DB 原文/列名', async () => {
    const tooLong = Object.assign(new Error("Data too long for column 'note' at row 1"), {
      code: 'ER_DATA_TOO_LONG',
      errno: 1406,
      sqlMessage: "Data too long for column 'note' at row 1",
    });
    const repo = repoWithQb(makeQb().qb, {
      save: jest.fn(async () => {
        throw tooLong;
      }),
    });
    const service = new LedgerService(repo);

    let caught: any;
    try {
      await service.create(createDto({ note: 'a'.repeat(31) }), 'U-1');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(LedgerFieldTooLongError);
    expect(caught.message).not.toContain('Data too long');
    expect(caught.message).not.toContain('note');
    expect(caught.message).toContain('超出长度上限');
  });

  it('1406 与数值越界不混判：1264 仍走 LedgerAmountOverflowError（分类不串）', async () => {
    const overflow = Object.assign(new Error("Out of range value for column 'amount_cents' at row 1"), {
      code: 'ER_WARN_DATA_OUT_OF_RANGE',
      errno: 1264,
    });
    const repo = repoWithQb(makeQb().qb, {
      save: jest.fn(async () => {
        throw overflow;
      }),
    });
    await expect(new LedgerService(repo).create(createDto(), 'U-1')).rejects.toBeInstanceOf(
      LedgerAmountOverflowError,
    );
  });
});

// ═══════════ list：强制归属 + 软删 + raw_text 不出参 ═══════════

describe('S2-list · user_id + deleted_at IS NULL + raw_text 不进列表', () => {
  it('🔴 SQL 必含 user_id = :userId 与 deleted_at IS NULL；select 不含 raw_text', async () => {
    const { qb, calls } = makeQb([{ id: 1, clientId: UUID }]);
    const repo = repoWithQb(qb);
    const service = new LedgerService(repo);
    await service.list({ limit: 20, offset: 0 } as ListEntriesQueryDto, 'U-1');

    const sql = flatSql(calls);
    expect(sql).toContain('userId');
    expect(sql).toContain('deletedAt');
    expect(sql).toContain('IS NULL');
    const selectCall = callOf(calls, 'select')[0];
    expect(selectCall).toBeDefined();
    expect(JSON.stringify(selectCall)).not.toContain('rawText');
    expect(JSON.stringify(selectCall)).not.toContain('raw_text');
  });

  it('可选过滤条件按传入逐条追加；limit/offset 走 take/skip', async () => {
    const { qb, calls } = makeQb([]);
    const repo = repoWithQb(qb);
    const service = new LedgerService(repo);
    const dto = { fromMs: 1_796_535_871_000, toMs: TS, categoryCode: 'food', direction: 'expense', limit: 20, offset: 40 } as ListEntriesQueryDto;
    const res = await service.list(dto, 'U-1');

    const sql = flatSql(calls);
    expect(sql).toContain('occurredAtMs');
    expect(sql).toContain('categoryCode');
    expect(sql).toContain('direction');
    expect(callOf(calls, 'skip')[0][1]).toBe(40);
    expect(callOf(calls, 'take')[0][1]).toBe(20);
    expect(res).toMatchObject({ limit: 20, offset: 40, total: 0 });
  });

  it('🔴 D-5 排序稳定：occurredAtMs DESC 后追加 id DESC（同毫秒跨页不重复/不漏行）', async () => {
    const { qb, calls } = makeQb([]);
    const repo = repoWithQb(qb);
    const service = new LedgerService(repo);
    await service.list({ limit: 20, offset: 0 } as ListEntriesQueryDto, 'U-1');

    const first = callOf(calls, 'orderBy')[0];
    expect(first).toEqual(['orderBy', 'e.occurredAtMs', 'DESC']);
    const stable = callOf(calls, 'addOrderBy')[0];
    expect(stable).toEqual(['addOrderBy', 'e.id', 'DESC']);
  });
});

// ═══════════ summary：聚合 SQL 形状（必测 ⑤）+ 只返有数据的桶 ═══════════

describe('S2-summary · 聚合 SQL 形状与空桶口径', () => {
  it('🔴 category 分组：SUM(amount_cents) + COUNT(*) + GROUP BY category_code', async () => {
    const { qb, calls } = makeQb([{ key: 'food', amountCents: '3500', count: '1' }]);
    const repo = repoWithQb(qb);
    const service = new LedgerService(repo);
    const res = await service.summary(
      { fromMs: 1_796_535_871_000, toMs: TS, groupBy: 'category', tzOffsetMin: 480 } as LedgerSummaryQueryDto,
      'U-1',
    );

    const sql = flatSql(calls);
    expect(sql).toContain('SUM(');
    expect(sql).toContain('amountCents');
    expect(sql).toContain('COUNT(');
    expect(callOf(calls, 'groupBy').length).toBeGreaterThan(0); // GROUP BY 真被调用（不是只在注释里）
    expect(sql).toContain('categoryCode');
    expect(sql).toContain('userId');
    expect(sql).toContain('deletedAt');
    expect(sql).toContain('IS NULL');
    expect(sql).toContain('occurredAtMs');
    // mysql2 SUM 读成 string → service 必须 Number() 转换
    expect(res.buckets[0]).toEqual({ key: 'food', amountCents: 3500, count: 1 });
    expect(res.totalCents).toBe(3500);
    expect(res.count).toBe(1);
  });

  it('🔴 period 分组：GROUP BY 用 occurred_at_ms + tz_offset_min 分桶表达式', async () => {
    const { qb, calls } = makeQb([{ key: '2026-12-08', amountCents: '7000', count: '2' }]);
    const repo = repoWithQb(qb);
    const service = new LedgerService(repo);
    const res = await service.summary(
      { fromMs: 1_796_535_871_000, toMs: TS, groupBy: 'period', tzOffsetMin: 480 } as LedgerSummaryQueryDto,
      'U-1',
    );

    const groupExpr = JSON.stringify(callOf(calls, 'groupBy'));
    expect(groupExpr).toContain('occurredAtMs');
    expect(groupExpr).toContain('tzOffsetMin');
    // D-2 防回退：FROM_UNIXTIME 会按会话时区二次位移，本地 19:00 的账被分到次日
    expect(groupExpr).not.toContain('FROM_UNIXTIME');
    expect(groupExpr).toContain('DATE_ADD');
    expect(res.buckets[0].key).toBe('2026-12-08');
    expect(res.totalCents).toBe(7000);
  });

  it('🔴 空桶口径：只返回 DB 有数据的桶，不存在的类目不补 0', async () => {
    const { qb } = makeQb([{ key: 'food', amountCents: '1200', count: '3' }]);
    const repo = repoWithQb(qb);
    const service = new LedgerService(repo);
    const res = await service.summary(
      { fromMs: 1, toMs: 2, groupBy: 'category' } as LedgerSummaryQueryDto,
      'U-1',
    );
    expect(res.buckets).toHaveLength(1);
    expect(res.buckets.some((b) => b.key === 'transport')).toBe(false);
    expect(res.totalCents).toBe(1200);
    expect(res.count).toBe(3);
  });

  it('空结果 → buckets=[] / totalCents=0 / count=0', async () => {
    const { qb } = makeQb([]);
    const repo = repoWithQb(qb);
    const service = new LedgerService(repo);
    const res = await service.summary(
      { fromMs: 1, toMs: 2, groupBy: 'category' } as LedgerSummaryQueryDto,
      'U-1',
    );
    expect(res).toMatchObject({ buckets: [], totalCents: 0, count: 0 });
  });

  it('响应元信息回显 groupBy / fromMs / toMs / tzOffsetMin', async () => {
    const { qb } = makeQb([]);
    const repo = repoWithQb(qb);
    const service = new LedgerService(repo);
    const res = await service.summary(
      { fromMs: 111, toMs: 222, groupBy: 'period', tzOffsetMin: 330 } as LedgerSummaryQueryDto,
      'U-1',
    );
    expect(res).toMatchObject({ groupBy: 'period', fromMs: 111, toMs: 222, tzOffsetMin: 330 });
  });
});
