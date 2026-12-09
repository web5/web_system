/**
 * ledger-batch.controller.spec.ts —— L-2-A 批量接口 controller 层（TDD 红→绿）
 *
 * 覆盖：POST /ai/ledger/entries/batch 静态路由存在、user_id 走 req.user.id、
 * 成功信封 {code:0,data:{...}}、批次失败 → HTTP 400 + code4000 + data.failedIndexes。
 * 纯单测：直接构造 controller + mock service，不起 HTTP / 不连 DB。
 */
import 'reflect-metadata';
import { HttpStatus, RequestMethod } from '@nestjs/common';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import type { Request, Response } from 'express';
import { LedgerController } from './ledger.controller';
import { LedgerService } from './ledger.service';
import { LedgerBatchInvalidError } from './ledger-errors';
import type { BatchCreateLedgerEntriesDto } from './dto/batch-create-ledger-entries.dto';

const BATCH = 'bbbbbbbb-3b4d-4f80-9a1e-2c3d4e5f6071';
const mockRes = () => {
  let status = HttpStatus.OK;
  const r = {
    status: jest.fn((s: number) => { status = s; return r; }),
    json: jest.fn(),
    getStatus: () => status,
  };
  return r as unknown as Response & { getStatus: () => number };
};
const reqWith = (id: string | number) => ({ user: { id, username: 'tester' } }) as unknown as Request & {
  user?: { id?: string | number; username?: string };
};
const batchDto = () => ({ batchId: BATCH, entries: [] }) as unknown as BatchCreateLedgerEntriesDto;

describe('L-2-A · POST entries/batch 静态路由 + 信封', () => {
  it('🔴 @Post(entries/batch) 静态子路径存在（无 :param 抢匹配）', () => {
    const fn = LedgerController.prototype.createBatch;
    expect(typeof fn).toBe('function');
    expect(Reflect.getMetadata(PATH_METADATA, fn)).toBe('entries/batch');
    expect(Reflect.getMetadata(METHOD_METADATA, fn)).toBe(RequestMethod.POST);
  });

  it('🔴 成功：user_id 走 req.user.id，返回 code=0 + 批次 data', async () => {
    const data = { batchId: BATCH, ids: ['1'], clientIds: ['c'], idempotentHit: false, createdAt: new Date() };
    const svc = { createBatch: jest.fn(async (_d: any, _u: string) => data) };
    const ctrl = new LedgerController(svc as unknown as LedgerService);
    const res = mockRes();
    const out = await (ctrl as any).createBatch(batchDto(), reqWith('REAL-USER-9'), res);

    expect(svc.createBatch).toHaveBeenCalledWith(expect.anything(), 'REAL-USER-9');
    expect(out.code).toBe(0);
    expect(out.data).toBe(data);
    expect((res as any).getStatus()).toBe(HttpStatus.OK);
  });

  it('🔴 批次某项非法：HTTP 400 + code4000 + data.failedIndexes', async () => {
    const svc = {
      createBatch: jest.fn(async () => { throw new LedgerBatchInvalidError([1, 3]); }),
    };
    const ctrl = new LedgerController(svc as unknown as LedgerService);
    const res = mockRes();
    const out = await (ctrl as any).createBatch(batchDto(), reqWith('REAL-USER-9'), res);

    expect((res as any).getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(out.code).toBe(4000);
    expect(out.message).toContain('第 2、4 笔');
    expect(out.data).toEqual({ failedIndexes: [1, 3] });
  });

  it('非批次业务异常照抛（交 Filter → 500，不吞真故障）', async () => {
    const svc = { createBatch: jest.fn(async () => { throw new Error('ECONNRESET'); }) };
    const ctrl = new LedgerController(svc as unknown as LedgerService);
    await expect(
      (ctrl as any).createBatch(batchDto(), reqWith('U-1'), mockRes()),
    ).rejects.toThrow('ECONNRESET');
  });
});
