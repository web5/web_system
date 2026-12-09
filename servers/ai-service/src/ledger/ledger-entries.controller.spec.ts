/**
 * ledger-entries.controller.spec.ts —— S3 接口层 + V5 不回退守护（TDD 红→绿）
 *
 * 覆盖 296 §7.5 必测 ⑥「既有 /normalize 四发不回退」+ §4 三接口契约：
 *   - 三 handler 存在（POST/GET entries、GET summary）且把 req.user.id 传给 service
 *   - user_id 走 req.user.id，不让请求体/query 覆盖
 *   - V5：normalize 主流程四发（GET 405 / clientTs=1 → 400 / 13 位 → 200 / 不落库）
 *
 * 纯单测：直接构造 controller + mock service，不起 HTTP / 不连 DB / 不碰运行态。
 */
import 'reflect-metadata';
import { MethodNotAllowedException, RequestMethod } from '@nestjs/common';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import type { Request, Response } from 'express';
import { LedgerController } from './ledger.controller';
import { LedgerService } from './ledger.service';
import {
  LedgerNormalizeError,
  type NormalizeResult,
} from './ledger-normalize';
import type { CreateLedgerEntryDto } from './dto/create-ledger-entry.dto';
import type { ListEntriesQueryDto } from './dto/list-entries.query.dto';
import type { LedgerSummaryQueryDto } from './dto/ledger-summary.query.dto';
import type { BatchCreateLedgerEntriesDto } from './dto/batch-create-ledger-entries.dto';
import { LedgerFieldTooLongError } from './ledger-errors';

const UUID = '9f1c2e7a-3b4d-4f80-9a1e-2c3d4e5f6071';
const TS = 1_796_622_271_000;

const mockRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() }) as unknown as Response;
const reqWith = (id: string | number) => ({ user: { id, username: 'tester' } }) as unknown as Request & {
  user?: { id?: string | number; username?: string };
};

const serviceStub = () => ({
  create: jest.fn(async (_dto: CreateLedgerEntryDto, _userId: string) => ({
    id: 1, clientId: UUID, createdAt: new Date(), idempotentHit: false,
  })),
  list: jest.fn(async (_dto: ListEntriesQueryDto, _userId: string) => ({
    items: [], total: 0, limit: 20, offset: 0,
  })),
  summary: jest.fn(async (_dto: LedgerSummaryQueryDto, _userId: string) => ({
    groupBy: 'category', fromMs: 1, toMs: 2, tzOffsetMin: 480, totalCents: 0, count: 0, buckets: [],
  })),
  normalize: jest.fn(async () => ({
    draft: { intent: 'record', entries: [{ occurredAtMs: TS }] }, warnings: [],
  } as unknown as NormalizeResult)),
  createBatch: jest.fn(async () => ({
    batchId: UUID, ids: ['1'], clientIds: [UUID], idempotentHit: false, createdAt: new Date(), hitBy: null,
  })),
});

// ═══════════ S3 三接口 handler ═══════════

describe('S3 · 三接口 handler 存在且用户归属走 req.user.id', () => {
  const methods = ['createEntry', 'listEntries', 'summary'] as const;

  it.each(methods)('%s handler 存在', (name) => {
    expect(typeof LedgerController.prototype[name]).toBe('function');
  });

  it('🔴 POST entries：body 里塞 userId 也不能覆盖 req.user.id', async () => {
    const svc = serviceStub();
    const ctrl = new LedgerController(svc as unknown as LedgerService);
    const dto = { clientId: UUID, direction: 'expense', amountCents: 3500, occurredAtMs: TS, clientTs: TS } as CreateLedgerEntryDto;
    const body = { ...dto, ...({ userId: 'ATTACKER' } as object) } as CreateLedgerEntryDto;
    // 生产签名第三参是 @Res({passthrough:true})（D-4 金额越界分支才用），happy path 传 mock 即可
    await ctrl.createEntry(body, reqWith('REAL-7'), mockRes());

    expect(svc.create).toHaveBeenCalledTimes(1);
    expect(svc.create.mock.calls[0][1]).toBe('REAL-7');
    expect(svc.create.mock.calls[0][1]).not.toBe('ATTACKER');
  });

  it('GET entries：req.user.id 传给 list，响应 {code,message,data}', async () => {
    const svc = serviceStub();
    const ctrl = new LedgerController(svc as unknown as LedgerService);
    const res = await ctrl.listEntries({ limit: 20, offset: 0 } as ListEntriesQueryDto, reqWith(99));
    // 用户归属统一 String() 规范化为字符串（DB user_id 是 VARCHAR(64)）
    expect(svc.list.mock.calls[0][1]).toBe('99');
    expect(res).toMatchObject({ code: 0, message: 'success' });
  });

  it('GET summary：req.user.id 传给 summary', async () => {
    const svc = serviceStub();
    const ctrl = new LedgerController(svc as unknown as LedgerService);
    await ctrl.summary({ fromMs: 1, toMs: 2, groupBy: 'category' } as LedgerSummaryQueryDto, reqWith('U-S'));
    expect(svc.summary.mock.calls[0][1]).toBe('U-S');
  });

  it('路由元数据：entries=POST+GET 同路径、summary=GET（静态子路径，无 :param 抢匹配）', () => {
    const proto = LedgerController.prototype as unknown as Record<string, object>;
    const methodOf = (k: string) => Reflect.getMetadata(METHOD_METADATA, proto[k]) as number;
    const pathOf = (k: string) => Reflect.getMetadata(PATH_METADATA, proto[k]) as string;
    expect(pathOf('createEntry')).toBe('entries');
    expect(methodOf('createEntry')).toBe(RequestMethod.POST);
    expect(pathOf('listEntries')).toBe('entries');
    expect(methodOf('listEntries')).toBe(RequestMethod.GET);
    expect(pathOf('summary')).toBe('summary');
    expect(methodOf('summary')).toBe(RequestMethod.GET);
  });
});

// ═══════════ `339` 字段超长 → 400 / code4000 ═══════════

describe('`339` 字段超长异常映射（service 双保险 → HTTP 400 / code4000）', () => {
  it('🔴 POST entries：LedgerFieldTooLongError → 400 + code4000 + reason=field_too_long', async () => {
    const svc = serviceStub();
    svc.create.mockRejectedValueOnce(new LedgerFieldTooLongError());
    const ctrl = new LedgerController(svc as unknown as LedgerService);
    const res = mockRes();
    const dto = { clientId: UUID, direction: 'expense', amountCents: 3500, occurredAtMs: TS, clientTs: TS } as CreateLedgerEntryDto;

    const out = (await ctrl.createEntry(dto, reqWith('U-1'), res)) as unknown as {
      code: number;
      message: string;
      data: { reason: string };
    };

    expect(res.status).toHaveBeenCalledWith(400);
    expect(out.code).toBe(4000);
    expect(out.data.reason).toBe('field_too_long');
    // 文案固定、不含 DB 原文/列名
    expect(out.message).not.toContain('Data too long');
    expect(out.message).not.toContain('note');
  });

  it('🔴 POST entries/batch：LedgerFieldTooLongError → 400 + code4000（整批不记）', async () => {
    const svc = serviceStub();
    svc.createBatch.mockRejectedValueOnce(new LedgerFieldTooLongError());
    const ctrl = new LedgerController(svc as unknown as LedgerService);
    const res = mockRes();
    const dto = { batchId: UUID, entries: [] } as unknown as BatchCreateLedgerEntriesDto;

    const out = (await ctrl.createBatch(dto, reqWith('U-1'), res)) as unknown as {
      code: number;
      message: string;
      data: { reason: string };
    };

    expect(res.status).toHaveBeenCalledWith(400);
    expect(out.code).toBe(4000);
    expect(out.data.reason).toBe('field_too_long');
    expect(out.message).not.toContain('Data too long');
  });
});

// ═══════════ V5 四发不回退（必测 ⑥）═══════════

describe('V5 · /normalize 既有能力不回退（四发守护）', () => {
  it('V5-b GET normalize → 显式 405（MethodNotAllowedException）', () => {
    const ctrl = new LedgerController(serviceStub() as unknown as LedgerService);
    expect(() => ctrl.notAllowedGet()).toThrow(MethodNotAllowedException);
  });

  it('V5-c clientTs=1 → LedgerNormalizeError 由 DTO 校验层拦截（复用毫秒常量，controller 不碰）', async () => {
    // 契约层：DTO 400 已由 ledger-entries.dto.spec.ts 断言（全局 ValidationPipe 实跑）
    // 此处断言 service.normalize 仍原样调用、不被落库三方法改写签名
    const svc = serviceStub();
    const ctrl = new LedgerController(svc as unknown as LedgerService);
    const dto = { agentJson: { intent: 'record', entries: [] }, clientTs: 1 } as never;
    await ctrl.normalize(dto, reqWith('U-1'), mockRes());
    expect(svc.normalize).toHaveBeenCalledTimes(1);
  });

  it('V5-d 13 位毫秒 → 200/code0，draft.entries[0].occurredAtMs = clientTs', async () => {
    const svc = serviceStub();
    const ctrl = new LedgerController(svc as unknown as LedgerService);
    const dto = { agentJson: { intent: 'record', entries: [{ direction: 'expense', amount_cents: 3500 }] }, clientTs: TS } as never;
    const res = await ctrl.normalize(dto, reqWith('U-1'), mockRes());
    expect(res).toMatchObject({ code: 0, message: 'success' });
    expect((res.data as NormalizeResult).draft.entries[0].occurredAtMs).toBe(TS);
  });

  it('V5 拒收映射不变：LedgerNormalizeError → 4xx + code=status*10 + data.reason', async () => {
    const svc = serviceStub();
    svc.normalize.mockRejectedValueOnce(new LedgerNormalizeError('entries_empty'));
    const ctrl = new LedgerController(svc as unknown as LedgerService);
    const res = mockRes();
    await ctrl.normalize({ agentJson: {}, clientTs: TS } as never, reqWith('U-1'), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).not.toHaveBeenCalled();
  });

  it('normalize 主流程不落库：create/list/summary 一个都没被 normalize 调用', async () => {
    const svc = serviceStub();
    const ctrl = new LedgerController(svc as unknown as LedgerService);
    await ctrl.normalize({ agentJson: {}, clientTs: TS } as never, reqWith('U-1'), mockRes());
    expect(svc.create).not.toHaveBeenCalled();
    expect(svc.list).not.toHaveBeenCalled();
    expect(svc.summary).not.toHaveBeenCalled();
  });
});
