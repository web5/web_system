/**
 * ledger-batch.dto.spec.ts —— L-2-A 批量 DTO 校验（TDD 红→绿）
 *
 * 覆盖 303 §6.1：batchId uuid v4 必填、entries 1..5 笔、逐笔复用 CreateLedgerEntryDto 校验、
 * direction 为 expense|income 非 null（M72）。DTO 层用裸 validate() 直接断言，不起 Nest。
 */
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BatchCreateLedgerEntriesDto } from './dto/batch-create-ledger-entries.dto';
import { CreateLedgerEntryDto } from './dto/create-ledger-entry.dto';

const BATCH = 'bbbbbbbb-3b4d-4f80-9a1e-2c3d4e5f6071';
const TS = 1_796_622_271_000;
const clientUuid = (n: number) => `cccccccc-0000-4000-8000-${String(n).padStart(12, '0')}`;

const entry = (n: number, over: Record<string, unknown> = {}) => ({
  clientId: clientUuid(n),
  direction: 'expense',
  amountCents: 100 * n,
  occurredAtMs: TS,
  clientTs: TS,
  categoryCode: 'food',
  note: '',
  ...over,
});

const dtoOf = (over: Record<string, unknown> = {}) =>
  plainToInstance(BatchCreateLedgerEntriesDto, {
    batchId: BATCH,
    entries: [entry(1), entry(2)],
    ...over,
  });

const props = async (obj: object) =>
  (await validate(obj)).map((e) => e.property);

describe('L-2-A · BatchCreateLedgerEntriesDto 边界', () => {
  it('🔴 合法批次：无校验错误', async () => {
    expect(await props(dtoOf())).toEqual([]);
  });

  it('🔴 batchId 必须是 uuid v4', async () => {
    expect(await props(dtoOf({ batchId: 'not-a-uuid' }))).toContain('batchId');
  });

  it('🔴 entries 为空 → 拒收', async () => {
    expect(await props(dtoOf({ entries: [] }))).toContain('entries');
  });

  it('🔴 entries 超过 5 笔 → 拒收', async () => {
    expect(await props(dtoOf({ entries: [1, 2, 3, 4, 5, 6].map((n) => entry(n)) }))).toContain('entries');
  });

  it('🔴 每笔复用单笔 DTO：direction=null / 非毫秒 clientTs 均报错', async () => {
    const badDirection = plainToInstance(CreateLedgerEntryDto, entry(1, { direction: null }));
    expect(await props(badDirection)).toContain('direction');

    const badTs = plainToInstance(CreateLedgerEntryDto, entry(1, { clientTs: 1_796_622_271 }));
    expect(await props(badTs)).toContain('clientTs');
  });

  it('🔴 direction=income 合法（枚举内）', async () => {
    const income = plainToInstance(CreateLedgerEntryDto, entry(1, { direction: 'income', categoryCode: 'salary' }));
    expect(await props(income)).toEqual([]);
  });
});
