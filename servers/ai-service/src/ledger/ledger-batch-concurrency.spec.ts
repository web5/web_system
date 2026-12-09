/**
 * ledger-batch-concurrency.spec.ts —— D-9（并发同批 1062/1213）/ D-10（真批次幂等键）用例
 *
 * 覆盖 `321` D-9/D-10 与 `324` v4 要求的全部分支：
 *   - 1062 且回读能判全 → 按幂等成功返回（不再 500）
 *   - 1062 且回读判不全 → `LedgerBatchConflictError`（controller 映射 409/code4090），且**文案无 DB 原文**
 *   - 1213 → 换新 QueryRunner 重试 1 次；两次都死 → 回读判不全 → 409
 *   - 同 batchId 不同 entries → 命中既有批次、零新增（D-10 A 语义）
 *   - 同 batchId 同 entries 重放 → 命中既有批次
 *   - 不同 batchId 同 clientId → 仍按 clientId 命中（兼容存量 batch_id=NULL 行）
 *   - 落库时每笔都带 batchId（否则 uniq_ledger_user_batch 形同虚设）
 *
 * 🔴 纯内存 mock：零 DB 连接、零落库 ⇒ 残留 0。真实并发两线程由 rd-tester 第二轮复跑。
 */
import 'reflect-metadata';
import { getMetadataArgsStorage, type Repository } from 'typeorm';
import { LedgerEntry } from './entities/ledger-entry.entity';
import { LedgerBatch } from './entities/ledger-batch.entity';
import { LedgerService } from './ledger.service';
import { LedgerBatchConflictError, LedgerBatchInvalidError } from './ledger-errors';
import type { BatchCreateLedgerEntriesDto } from './dto/batch-create-ledger-entries.dto';
import type { CreateLedgerEntryDto } from './dto/create-ledger-entry.dto';

const USER = 'aaaaaaaa-3b4d-4f80-9a1e-2c3d4e5f6071';
const BATCH = 'bbbbbbbb-3b4d-4f80-9a1e-2c3d4e5f6071';
const BATCH_OTHER = 'dddddddd-3b4d-4f80-9a1e-2c3d4e5f6071';
const TS = 1_796_622_271_000;

const clientUuid = (n: number) => `cccccccc-0000-4000-8000-${String(n).padStart(12, '0')}`;

const entry = (n: number, over: Partial<CreateLedgerEntryDto> = {}): CreateLedgerEntryDto =>
  ({
    clientId: clientUuid(n),
    direction: 'expense',
    amountCents: 100 * n,
    occurredAtMs: TS,
    clientTs: TS,
    categoryCode: 'food',
    note: `tf-326-${n}`,
    tzOffsetMin: 480,
    source: 'manual',
    parsePath: 'rule',
    asrChannel: 'none',
    rawText: 'tf-326-原文不出参',
    modelId: '',
    fallbackUsed: 0,
    agentDefId: 'ledger',
    ...over,
  }) as CreateLedgerEntryDto;

const batchDto = (entries: CreateLedgerEntryDto[], batchId = BATCH): BatchCreateLedgerEntriesDto =>
  ({ batchId, entries }) as BatchCreateLedgerEntriesDto;

const row = (id: number, clientId: string, batchId: string | null = null) => ({
  id,
  clientId,
  batchId,
  userId: USER,
  createdAt: new Date('2026-12-09T00:00:00Z'),
});

/** 造一个带 errno 的 DB 错误（mysql2 形状） */
const dbError = (code: string, errno: number, message = '') => {
  const e = new Error(message || code) as Error & { code?: string; errno?: number; sqlMessage?: string };
  e.code = code;
  e.errno = errno;
  e.sqlMessage = message;
  return e;
};

/**
 * @param opts.existingByBatch  (userId,batchId) 回读命中行
 * @param opts.existingByClient (userId,clientId IN …) 回读命中行
 * @param opts.failPlan         第 N 次事务（0-based）在第 at 笔 save 时抛 error
 */
function makeHarness(opts: {
  existingByBatch?: any[];
  existingByClient?: any[];
  failPlan?: Array<{ at: number; error: Error } | null>;
  /**
   * true → **事务前的 clientId 幂等预检**强制返回空（`ledger.service.ts` 那次 find）。
   * 用于「必须先开事务、在 save 时撞 1062/1213」的用例：否则预检先命中会短路，永远走不到事务分支。
   * 事务失败后的回读（`findExistingBatch` → clientIds）仍返回 `existingByClient`。
   */
  firstClientFindEmpty?: boolean;
  /**
   * true → **第一次** batchId 回读（P5 后的 `createBatch` ⓪ 预检）返回空，
   * 之后的回读（1062 后的 `findExistingBatch`）返回 `existingByBatch`。
   * 用于「键行 PK 撞 1062 → 回读命中」这类必须先真正进事务的用例。
   */
  firstBatchFindEmpty?: boolean;
  /** 第 N 次事务（0-based）的**键行 insert** 抛 error（模拟 `ledger_batches.PRIMARY` 1062） */
  keyInsertPlan?: Array<Error | null>;
} = {}) {
  const qrs: any[] = [];
  const saves: any[] = [];
  const batchKeyInserts: any[] = [];
  const counters = { connect: 0, start: 0, commit: 0, rollback: 0, release: 0 };

  const makeQr = (attempt: number) => {
    const plan = opts.failPlan?.[attempt] ?? null;
    const keyPlan = opts.keyInsertPlan?.[attempt] ?? null;
    let n = 0;
    const qr = {
      connect: jest.fn(async () => { counters.connect++; }),
      startTransaction: jest.fn(async () => { counters.start++; }),
      commitTransaction: jest.fn(async () => { counters.commit++; }),
      rollbackTransaction: jest.fn(async () => { counters.rollback++; }),
      release: jest.fn(async () => { counters.release++; }),
      manager: {
        // 批次键行写入：**必须走 queryRunner**（同事务），否则失败批留幽灵键行 ⇒ batchId 永久锁死
        insert: jest.fn(async (_E: any, values: any) => {
          if (keyPlan) throw keyPlan;
          batchKeyInserts.push(values);
        }),
        save: jest.fn(async (_E: any, entity: any) => {
          n++;
          if (plan && n === plan.at) throw plan.error;
          saves.push(entity);
          return { ...entity, id: 1000 + saves.length, createdAt: new Date('2026-12-09T00:00:00Z') };
        }),
      },
    };
    qrs.push(qr);
    return qr;
  };

  // clientId 维度 find 的调用序号：第 1 次 = 事务前幂等预检，之后 = 1062/1213 后的回读
  let clientFindCalls = 0;
  // batchId 维度 find 的调用序号：第 1 次 = P5 的 ⓪ 预检，之后 = 1062 后的回读
  let batchFindCalls = 0;
  const repo = {
    find: jest.fn(async (arg?: any) => {
      if (arg?.where && 'batchId' in arg.where) {
        batchFindCalls += 1;
        if (opts.firstBatchFindEmpty && batchFindCalls === 1) return [];
        return opts.existingByBatch ?? [];
      }
      clientFindCalls += 1;
      if (opts.firstClientFindEmpty && clientFindCalls === 1) return [];
      return opts.existingByClient ?? [];
    }),
    create: jest.fn((x: any) => ({ ...x })),
    findOne: jest.fn(async () => null),
    save: jest.fn(async (x: any) => ({ ...x })),
  } as unknown as Repository<LedgerEntry>;

  const ds = { createQueryRunner: jest.fn(() => makeQr(qrs.length)) } as any;
  return { service: new LedgerService(repo, ds), qrs, saves, batchKeyInserts, counters, repo, ds };
}

/** 断言文案/对象里不含任何 DB 原文与内部标识（D-9 硬约束） */
const expectNoDbLeak = (text: string) => {
  for (const bad of ['Duplicate entry', 'uniq_ledger', 'ledger_entries', 'Deadlock found', 'ER_DUP_ENTRY', clientUuid(1)]) {
    expect(text).not.toContain(bad);
  }
};

describe('D-9 · 并发同批 1062 / 1213 分类兜底', () => {
  it('🔴 1062 且回读按 clientId 判全 → 幂等成功（idempotentHit=true、零新增、不 500）', async () => {
    const dup = dbError('ER_DUP_ENTRY', 1062, "Duplicate entry '1-xxx' for key 'ledger_entries.uniq_ledger_user_client'");
    const h = makeHarness({
      failPlan: [{ at: 1, error: dup }],
      existingByClient: [row(701, clientUuid(1)), row(702, clientUuid(2))],
      // 预检放空 → 必须进事务撞 1062；回读时才返回既有两行
      firstClientFindEmpty: true,
    });

    const res = await h.service.createBatch(batchDto([1, 2].map((n) => entry(n))), USER);

    expect(res.idempotentHit).toBe(true);
    expect(res.ids).toEqual(['701', '702']);
    expect(res.clientIds).toEqual([clientUuid(1), clientUuid(2)]);
    // 反证「确实打到了事务分支」，而不是被幂等预检短路成假绿
    expect(h.ds.createQueryRunner).toHaveBeenCalledTimes(1);
    expect(h.counters.start).toBe(1);
    expect(h.counters.rollback).toBe(1);
    expect(h.counters.commit).toBe(0);
    expect(h.saves).toHaveLength(0);
  });

  it('🔴 1062 且回读判不全 → LedgerBatchConflictError（409 语义），文案零 DB 原文', async () => {
    const dup = dbError('ER_DUP_ENTRY', 1062, "Duplicate entry '1-xxx' for key 'ledger_entries.uniq_ledger_user_client'");
    const h = makeHarness({ failPlan: [{ at: 1, error: dup }] });

    let caught: any;
    try {
      await h.service.createBatch(batchDto([1, 2].map((n) => entry(n))), USER);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(LedgerBatchConflictError);
    expectNoDbLeak(caught.message);
    expectNoDbLeak(JSON.stringify({ m: caught.message }));
  });

  it('🔴 1213 死锁 → 换新 QueryRunner 重试 1 次并成功（复用旧连接会再死）', async () => {
    const dl = dbError('ER_LOCK_DEADLOCK', 1213, 'Deadlock found when trying to get lock; try restarting transaction');
    const h = makeHarness({ failPlan: [{ at: 1, error: dl }, null] });

    const res = await h.service.createBatch(batchDto([1, 2].map((n) => entry(n))), USER);

    expect(h.ds.createQueryRunner).toHaveBeenCalledTimes(2); // 每次事务都新建 runner
    expect(h.counters.start).toBe(2);
    expect(h.counters.rollback).toBe(1); // 只有第一次事务回滚
    expect(h.counters.commit).toBe(1);
    expect(res.idempotentHit).toBe(false);
    expect(res.ids).toEqual(['1001', '1002']);
  });

  it('🔴 1213 两次都死且回读判不全 → 409 语义，且只重试 1 次（不无限重试）', async () => {
    const dl = dbError('ER_LOCK_DEADLOCK', 1213, 'Deadlock found when trying to get lock; try restarting transaction');
    const h = makeHarness({ failPlan: [{ at: 1, error: dl }, { at: 1, error: dl }] });

    await expect(
      h.service.createBatch(batchDto([1, 2].map((n) => entry(n))), USER),
    ).rejects.toBeInstanceOf(LedgerBatchConflictError);
    expect(h.ds.createQueryRunner).toHaveBeenCalledTimes(2); // 首发 + 重试 1 次
    expect(h.counters.start).toBe(2);
  });

  it('非 1062/1213 的真故障照抛（不被吞成幂等）', async () => {
    const h = makeHarness({ failPlan: [{ at: 1, error: new Error('ECONNRESET') }] });
    await expect(
      h.service.createBatch(batchDto([entry(1)]), USER),
    ).rejects.toThrow('ECONNRESET');
  });
});

describe('D-10 · batch_id 真批次幂等键', () => {
  it('🔴 每笔落库都带 batchId，且同批只写 1 行键行（ledger_batches PK 是唯一性载体）', async () => {
    const h = makeHarness();
    await h.service.createBatch(batchDto([1, 2, 3].map((n) => entry(n))), USER);

    // 事实不变：3 笔明细都带同一个 batchId（一行批次 = N 行明细，**不得**再靠行上唯一索引）
    expect(h.saves).toHaveLength(3);
    for (const s of h.saves) expect(s.batchId).toBe(BATCH);

    // 新增：唯一性载体是键表 —— 同一批**恰 1 条**键行，且 (userId, batchId) 正确
    expect(h.batchKeyInserts).toHaveLength(1);
    expect(h.batchKeyInserts[0]).toEqual({ userId: USER, batchId: BATCH });
    // 键行与明细**同一事务**：commit 1 次、rollback 0 次
    expect(h.counters.commit).toBe(1);
    expect(h.counters.rollback).toBe(0);
  });

  it('🔴 键行撞 1062（ledger_batches.PRIMARY）→ 回读整批命中则幂等成功，不 4090', async () => {
    const dup = dbError(
      'ER_DUP_ENTRY',
      1062,
      "Duplicate entry 'x-y' for key 'ledger_batches.PRIMARY'",
    );
    const h = makeHarness({
      // ⓪ 预检先放空 → 必须真正进事务；1062 后的回读返回既有两行
      firstBatchFindEmpty: true,
      keyInsertPlan: [dup],
      existingByBatch: [row(701, clientUuid(1), BATCH), row(702, clientUuid(2), BATCH)],
    });

    const res = await h.service.createBatch(batchDto([1, 2].map((n) => entry(n))), USER);

    expect(res.idempotentHit).toBe(true);
    expect(res.hitBy).toBe('batch');
    expect(res.ids).toEqual(['701', '702']);
    expect(h.saves).toHaveLength(0); // 键行先撞 → 一笔明细都没写
    expect(h.counters.rollback).toBe(1);
    expect(h.counters.commit).toBe(0);
  });

  it('🔴 同 batchId 不同 entries → 命中既有批次（零新增、返回既有 ids）', async () => {
    const h = makeHarness({
      existingByBatch: [row(701, clientUuid(1), BATCH), row(702, clientUuid(2), BATCH)],
    });
    // 请求换成另外两个 clientId，但 batchId 相同
    const res = await h.service.createBatch(
      batchDto([3, 4].map((n) => entry(n)), BATCH),
      USER,
    );

    expect(res.idempotentHit).toBe(true);
    expect(res.ids).toEqual(['701', '702']);
    expect(res.clientIds).toEqual([clientUuid(1), clientUuid(2)]);
    expect(h.saves).toHaveLength(0);
    expect(h.counters.commit).toBe(0);
  });

  it('🔴 同 batchId 同 entries 重放 → 命中既有批次（不重复记账）', async () => {
    const h = makeHarness({
      existingByBatch: [row(701, clientUuid(1), BATCH), row(702, clientUuid(2), BATCH)],
    });
    const res = await h.service.createBatch(batchDto([1, 2].map((n) => entry(n)), BATCH), USER);

    expect(res.idempotentHit).toBe(true);
    expect(res.ids).toEqual(['701', '702']);
    expect(h.saves).toHaveLength(0);
  });

  it('🔴 不同 batchId 但同 clientId → 仍按 clientId 命中（兼容存量 batch_id=NULL 行）', async () => {
    const h = makeHarness({
      existingByClient: [row(701, clientUuid(1), null), row(702, clientUuid(2), null)],
    });
    const res = await h.service.createBatch(
      batchDto([1, 2].map((n) => entry(n)), BATCH_OTHER),
      USER,
    );

    expect(res.idempotentHit).toBe(true);
    expect(res.ids).toEqual(['701', '702']);
    // 🔴 出参变更（已批准）：client 命中回**既有行的真实 batch_id**（存量行为 NULL），
    //    不再把请求的 BATCH_OTHER 回显成一个从未落库的批次；并给出命中来源。
    expect(res.batchId).toBeNull();
    expect(res.hitBy).toBe('client');
    expect(h.saves).toHaveLength(0);
  });

  it('🔴 P5：已提交 batchId 的重放跳过逐笔内容校验（内容非法仍 200 + 首批 N1 个 ids）', async () => {
    const h = makeHarness({
      existingByBatch: [row(701, clientUuid(1), BATCH), row(702, clientUuid(2), BATCH)],
    });
    // 内容非法：amountCents 超上限（DTO @Max 会拒）、direction 非法、clientId 非 uuid
    const bad = [
      entry(1, { amountCents: 10 ** 12, direction: 'not-a-direction' as any }),
      entry(2, { clientId: 'not-a-uuid' }),
    ];
    const res = await h.service.createBatch(batchDto(bad, BATCH), USER);

    expect(res.idempotentHit).toBe(true);
    expect(res.hitBy).toBe('batch');
    // 回显 = 首批 N1（2 个），**不按本次请求笔数**，也不因内容非法变 400
    expect(res.ids).toEqual(['701', '702']);
    expect(res.ids).toHaveLength(2);
    expect(h.saves).toHaveLength(0);
    expect(h.ds.createQueryRunner).not.toHaveBeenCalled(); // 命中在事务之前，零写
  });

  it('🔴 P5 边界：新 batchId 仍拦「同批内重复 clientId」（跳过范围只有已提交批次）', async () => {
    const h = makeHarness(); // 库里没有该 batchId
    let caught: any;
    try {
      await h.service.createBatch(batchDto([entry(1), entry(1)], BATCH), USER);
    } catch (e) {
      caught = e;
    }
    expect(caught?.failedIndexes).toEqual([1]); // 第 2 笔起标非法
    expect(h.saves).toHaveLength(0);
    expect(h.batchKeyInserts).toHaveLength(0);
  });

  it('🔴 c2：已提交 batchId + 同批 clientId 重复 → **仍 400**（不得因命中而静默变 200）', async () => {
    const h = makeHarness({
      existingByBatch: [row(701, clientUuid(1), BATCH)],
    });
    let caught: any;
    try {
      // batchId 已提交过，但请求自身重复声明同一 clientId
      await h.service.createBatch(batchDto([entry(1), entry(1)], BATCH), USER);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(LedgerBatchInvalidError);
    expect(caught.failedIndexes).toEqual([1]); // 指向第 2 个重复项
    // 文案必须与 V3.7「部分 clientId 已属于别的批次」可区分
    expect(caught.message).toContain('同一批内 clientId 重复');
    expect(caught.message).not.toContain('字段不合法');
    expect(h.saves).toHaveLength(0);
    expect(h.batchKeyInserts).toHaveLength(0);
    expect(h.ds.createQueryRunner).not.toHaveBeenCalled();
  });

  it('🔴 换 batchId 必须产生**第 2 条**键行（防键行被写成常量）', async () => {
    const h = makeHarness();
    await h.service.createBatch(batchDto([entry(1)], BATCH), USER);
    await h.service.createBatch(batchDto([entry(2)], BATCH_OTHER), USER);

    expect(h.batchKeyInserts).toHaveLength(2);
    expect(h.batchKeyInserts.map((k: any) => k.batchId)).toEqual([BATCH, BATCH_OTHER]);
    expect(h.batchKeyInserts.map((k: any) => k.userId)).toEqual([USER, USER]);
  });

  it('部分 clientId 已存在（并发单笔写入）→ 仍按既有语义报冲突下标、零新增', async () => {
    const h = makeHarness({
      existingByClient: [row(701, clientUuid(1), null)],
    });
    let caught: any;
    try {
      await h.service.createBatch(batchDto([1, 2].map((n) => entry(n))), USER);
    } catch (e) {
      caught = e;
    }
    expect(caught?.failedIndexes).toEqual([0]);
    expect(h.saves).toHaveLength(0);
  });
});

/**
 * 实体元数据守门（零 DB、零连接）—— 把「唯一性载体在批次而不在行」绑成机器判据。
 * 只用 `getMetadataArgsStorage()`：不连库、不需要 synchronize、跑得比任何集成测试都快。
 * 🔴 防的是「修完又被改回去」：任何人把 `entity:36` 的 `unique:true` 加回来，本用例立刻红。
 */
describe('实体元数据守门 · 唯一性载体（零 DB）', () => {
  const storage = getMetadataArgsStorage();

  it('🔴 LedgerEntry 上不存在 (userId,batchId) 唯一索引；旧名不得残留', () => {
    const idx = storage.indices.filter((i) => i.target === LedgerEntry);

    // 1) 行上不得有 (userId,batchId) 的唯一索引（P0-1 结构性复发的唯一入口）
    const batchUnique = idx.filter(
      (i) => i.unique === true && (i.columns as string[]).includes('batchId'),
    );
    expect(batchUnique).toEqual([]);

    // 2) 普通索引必须就位：改名后仍供 findByBatchId 回读（去 unique 但不删索引）
    const plain = idx.filter((i) => i.name === 'idx_ledger_user_batch');
    expect(plain).toHaveLength(1);
    expect(plain[0].unique).toBeFalsy();
    expect(plain[0].columns as string[]).toEqual(['userId', 'batchId']);

    // 3) 旧名 uniq_ledger_user_batch 不得残留：残留 ⇒ 0034 的 DROP 目标消失、下次 boot 又建唯一索引
    expect(idx.some((i) => i.name === 'uniq_ledger_user_batch')).toBe(false);

    // 4) clientId 唯一键是另一条契约，不得被顺手改掉
    const clientUnique = idx.filter(
      (i) => i.unique === true && (i.columns as string[]).includes('clientId'),
    );
    expect(clientUnique).toHaveLength(1);
  });

  it('🔴 LedgerBatch 元数据与 0034 DDL 逐字对齐（PK / 显式 length / precision 6 / 无 comment）', () => {
    // 表名
    const tables = storage.tables.filter((t) => t.target === LedgerBatch).map((t) => t.name);
    expect(tables).toEqual(['ledger_batches']);

    const cols = storage.columns.filter((c) => c.target === LedgerBatch);
    // PK = (user_id, batch_id)：批次级唯一性的唯一 DB 载体
    expect(
      cols.filter((c) => c.options.primary).map((c) => c.options.name).sort(),
    ).toEqual(['batch_id', 'user_id']);

    const byName = new Map(cols.map((c) => [c.options.name, c.options]));
    // 🔴 显式 length 必须存在：TypeORM 对 varchar 默认 255 ≠ 64 ⇒ 首启 CHANGE user_id
    expect(byName.get('user_id')).toMatchObject({ type: 'varchar', length: 64 });
    expect(byName.get('batch_id')).toMatchObject({ type: 'varchar', length: 36 });
    expect(byName.get('created_at')).toMatchObject({ type: 'datetime', precision: 6 });

    // 🔴 任何列都不许写 DB comment（写了首启必 CHANGE，DDL 判据直接打红）
    for (const c of cols) expect(c.options.comment).toBeUndefined();
  });
});
