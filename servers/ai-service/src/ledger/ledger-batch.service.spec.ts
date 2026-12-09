/**
 * ledger-batch.service.spec.ts —— L-2-A 批量落库 service 用例（TDD 红→绿）
 *
 * 覆盖 303-V16：5 笔全成 / 1 笔非法整批 rollback + failedIndexes / 同 batchId 重传幂等同 ids /
 * 非法 direction → 批次错误（controller 映射 400）/ ids 为 string（bigint 序列化）。
 * 🔴 纯内存 mock：零 DB 连接、零 tf-296- 数据落库 ⇒ 残留 0。
 */
import 'reflect-metadata';
import type { Repository } from 'typeorm';
import { LedgerEntry } from './entities/ledger-entry.entity';
import { LedgerService } from './ledger.service';
import { LedgerBatchInvalidError, LedgerFieldTooLongError } from './ledger-errors';
import type { BatchCreateLedgerEntriesDto } from './dto/batch-create-ledger-entries.dto';
import type { CreateLedgerEntryDto } from './dto/create-ledger-entry.dto';

const USER = 'aaaaaaaa-3b4d-4f80-9a1e-2c3d4e5f6071';
const BATCH = 'bbbbbbbb-3b4d-4f80-9a1e-2c3d4e5f6071';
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
    note: `tf-296-batch-${n}`,
    tzOffsetMin: 480,
    source: 'manual',
    parsePath: 'rule',
    asrChannel: 'none',
    rawText: 'tf-296-原文不出参',
    modelId: '',
    fallbackUsed: 0,
    agentDefId: 'ledger',
    ...over,
  }) as CreateLedgerEntryDto;

const batchDto = (entries: CreateLedgerEntryDto[]): BatchCreateLedgerEntriesDto =>
  ({ batchId: BATCH, entries }) as BatchCreateLedgerEntriesDto;

function makeHarness(opts: { existing?: any[]; existingByBatch?: any[]; saveFailAt?: number } = {}) {
  const calls = {
    saves: [] as any[],
    connect: 0,
    start: 0,
    commit: 0,
    rollback: 0,
    release: 0,
  };
  const qr = {
    connect: jest.fn(async () => { calls.connect++; }),
    startTransaction: jest.fn(async () => { calls.start++; }),
    commitTransaction: jest.fn(async () => { calls.commit++; }),
    rollbackTransaction: jest.fn(async () => { calls.rollback++; }),
    release: jest.fn(async () => { calls.release++; }),
    manager: {
      // P1：批次键行（ledger_batches）由 insertBatchTx 在**同一事务**内先写一行
      insert: jest.fn(async () => undefined),
      save: jest.fn(async (_E: any, entity: any) => {
        if (opts.saveFailAt && calls.saves.length + 1 === opts.saveFailAt) {
          throw new Error('tf-296-DB-down');
        }
        calls.saves.push(entity);
        return { ...entity, id: 1000 + calls.saves.length, createdAt: new Date('2026-12-09T00:00:00Z') };
      }),
    },
  };
  const repo = {
    // D-10 起预检先按 batchId 回读、再按 clientId：mock 必须按 where 分流，
    // 否则「部分 clientId 已存在」会被误判成「同批次命中」而静默变绿。
    find: jest.fn(async (arg?: any) =>
      arg?.where && 'batchId' in arg.where ? opts.existingByBatch ?? [] : opts.existing ?? [],
    ),
    create: jest.fn((x: any) => ({ ...x })),
    findOne: jest.fn(async () => null),
    save: jest.fn(async (x: any) => ({ ...x })),
  } as unknown as Repository<LedgerEntry>;
  const ds = { createQueryRunner: jest.fn(() => qr) } as any;
  const service = new LedgerService(repo, ds);
  return { service, calls, repo, qr };
}

describe('L-2-A · 303-V16 批量事务一致', () => {
  it('🔴 5 笔全成：一次 commit、零 rollback、ids 为 string、clientIds 逐笔保留', async () => {
    const h = makeHarness();
    const dto = batchDto([1, 2, 3, 4, 5].map((n) => entry(n)));
    const res = await (h.service as any).createBatch(dto, USER);

    expect(h.calls.start).toBe(1);
    expect(h.calls.commit).toBe(1);
    expect(h.calls.rollback).toBe(0);
    expect(h.calls.saves).toHaveLength(5);
    expect(res.ids).toEqual(['1001', '1002', '1003', '1004', '1005']);
    expect(res.clientIds).toEqual(dto.entries.map((e) => e.clientId));
    expect(res.batchId).toBe(BATCH);
    expect(res.idempotentHit).toBe(false);
    expect(JSON.stringify(res)).not.toContain('rawText');
  });

  it('🔴 1 笔 direction 非法：整批 rollback、failedIndexes=[2]、零写入', async () => {
    const h = makeHarness();
    const entries = [1, 2, 3].map((n) => entry(n));
    entries[2].direction = 'bogus' as any;
    let caught: any;
    try {
      await (h.service as any).createBatch(batchDto(entries), USER);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(LedgerBatchInvalidError);
    expect(caught.failedIndexes).toEqual([2]);
    expect(caught.message).toContain('第 3 笔');
    // 逐笔校验是事务前置闸门：非法项不开事务（fail-fast），零写入即「整批未记」
    expect(h.calls.commit).toBe(0);
    expect(h.calls.saves).toHaveLength(0);
    // 真正的事务 rollback 由下方「insert 第 3 笔失败」用例覆盖
  });

  it('🔴 同 batchId 重传：返回既有 ids、idempotentHit=true、零新增行', async () => {
    const existing = [1, 2].map((n) => ({
      id: 700 + n,
      clientId: clientUuid(n),
      userId: USER,
      createdAt: new Date('2026-12-01T00:00:00Z'),
    }));
    const h = makeHarness({ existing });
    const dto = batchDto([1, 2].map((n) => entry(n)));
    const res = await (h.service as any).createBatch(dto, USER);

    expect(res.ids).toEqual(['701', '702']);
    expect(res.idempotentHit).toBe(true);
    expect(h.calls.saves).toHaveLength(0);
    expect(h.calls.commit).toBe(0);
  });

  it('重复 clientId：failedIndexes 标出重复项、整批不落库', async () => {
    const h = makeHarness();
    const entries = [entry(1), entry(1)];
    let caught: any;
    try {
      await (h.service as any).createBatch(batchDto(entries), USER);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LedgerBatchInvalidError);
    expect(caught.failedIndexes).toEqual([1]);
    expect(h.calls.saves).toHaveLength(0);
  });

  it('insert 阶段第 3 笔 DB 异常：rollback 且 commit 未调用（禁止半成功）', async () => {
    const h = makeHarness({ saveFailAt: 3 });
    await expect(
      (h.service as any).createBatch(batchDto([1, 2, 3, 4].map((n) => entry(n))), USER),
    ).rejects.toThrow('tf-296-DB-down');
    expect(h.calls.rollback).toBe(1);
    expect(h.calls.commit).toBe(0);
    expect(h.calls.release).toBe(1);
  });

  it('部分 clientId 已存在（并发单笔写入）：冲突下标返回、不产生第二组行', async () => {
    const existing = [{ id: 701, clientId: clientUuid(1), userId: USER, createdAt: new Date() }];
    const h = makeHarness({ existing });
    let caught: any;
    try {
      await (h.service as any).createBatch(batchDto([1, 2].map((n) => entry(n))), USER);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LedgerBatchInvalidError);
    expect(caught.failedIndexes).toEqual([0]);
    expect(h.calls.saves).toHaveLength(0);
  });

  /**
   * `339` · 注入 DB 1406 的整批回滚复证（键表同事务，后续「键表同事务」重证复用本用例）
   *
   * 场景：DTO `@MaxLength` 已拦超长，但若将来漏网（新字段 / DTO 回退），写第 2 笔时 DB 抛
   * `Data too long for column 'note'`。断言三件事：
   *   1. 转 `LedgerFieldTooLongError`，文案脱敏（不含 DB 原文 / 列名）→ controller 可映射 400；
   *   2. 事务 rollback 且**从未 commit** ⇒ `ledger_batches` 键行不留残留（同 batchId 不被永久锁死）；
   *   3. 键行 insert 发生在 rollback 之前、且走 queryRunner.manager（同一事务，非 repo 直写）。
   */
  it('🔴 `339` 注入 1406：整批 rollback、键行无残留、错误脱敏', async () => {
    const h = makeHarness();
    const tooLong = Object.assign(new Error("Data too long for column 'note' at row 1"), {
      code: 'ER_DATA_TOO_LONG',
      errno: 1406,
      sqlMessage: "Data too long for column 'note' at row 1",
    });
    let savedCount = 0;
    (h.qr.manager.save as jest.Mock).mockImplementation(async (_E: any, entity: any) => {
      savedCount += 1;
      if (savedCount === 2) throw tooLong;
      return { ...entity, id: 1000 + savedCount, createdAt: new Date('2026-12-09T00:00:00Z') };
    });

    let caught: any;
    try {
      await (h.service as any).createBatch(batchDto([1, 2, 3].map((n) => entry(n))), USER);
    } catch (err) {
      caught = err;
    }

    // 1) 错误类型 + 文案脱敏
    expect(caught).toBeInstanceOf(LedgerFieldTooLongError);
    expect(caught.message).not.toContain('Data too long');
    expect(caught.message).not.toContain('note');
    expect(caught.message).toContain('超出长度上限');

    // 2) 整批回滚：commit 零次、rollback 一次、连接已释放
    expect(h.calls.commit).toBe(0);
    expect(h.calls.rollback).toBe(1);
    expect(h.calls.release).toBe(1);

    // 3) 键行在事务内、回滚前写入；行写入只走 queryRunner.manager（repo.save 零调用）
    expect(h.qr.manager.insert).toHaveBeenCalledTimes(1);
    expect((h.repo as any).save).not.toHaveBeenCalled();
    const insertOrder = (h.qr.manager.insert as jest.Mock).mock.invocationCallOrder[0];
    const rollbackOrder = (h.qr.rollbackTransaction as jest.Mock).mock.invocationCallOrder[0];
    expect(insertOrder).toBeLessThan(rollbackOrder);
  });
});
