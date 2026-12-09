/**
 * ledger-entries.dto.spec.ts —— 后台记账接口 S1 · DTO 边界用例（TDD 红→绿）
 *
 * 覆盖 296 §7.5 必测 ①②④ + §6.2 契约：
 *   ① CreateLedgerEntryDto.clientTs：10 位秒值 → 400；13 位毫秒 → 通过（复用既有毫秒常量）
 *   ② direction 脏值 / 缺省 → 400
 *   ③ ListEntriesQueryDto.limit 越界（>100）→ 400；默认值
 *   ④ LedgerSummaryQueryDto.fromMs > toMs → 400；groupBy 越界 → 400
 *
 * 🔴 断言里的毫秒边界**故意写死字面量、不引实现常量**（同 ledger-reject.spec.ts 纪律）：
 *    测试若引用实现的常量，实现把 1e12 改小测试会跟着变绿 —— 自证绿不是护栏。
 */
import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { getMetadataArgsStorage } from 'typeorm';
import {
  CreateLedgerEntryDto,
  LEDGER_ASR_CHANNELS,
  LEDGER_PARSE_PATHS,
  LEDGER_SOURCES,
} from './dto/create-ledger-entry.dto';
import { ListEntriesQueryDto } from './dto/list-entries.query.dto';
import { LedgerSummaryQueryDto } from './dto/ledger-summary.query.dto';
import { AMOUNT_MAX_CENTS, NOTE_MAX_CHARS } from './ledger-normalize';
import { LEDGER_FIELD_MAX } from './ledger-field-limits';
import { LedgerEntry } from './entities/ledger-entry.entity';

const UUID_V4 = '9f1c2e7a-3b4d-4f80-9a1e-2c3d4e5f6071';
const TS_MS = 1_796_622_271_000; // 13 位毫秒
const MIN_MS = 1_000_000_000_000;
const MAX_MS = 4_100_000_000_000;

const baseCreate = (over: Partial<CreateLedgerEntryDto> = {}) =>
  plainToInstance(CreateLedgerEntryDto, {
    clientId: UUID_V4,
    direction: 'expense',
    amountCents: 3500,
    occurredAtMs: TS_MS,
    clientTs: TS_MS,
    ...over,
  });

/** 返回指定属性上的约束错误（无则 undefined） */
const constraintOf = async (dto: object, property: string) => {
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: false });
  return errors.find((e) => e.property === property)?.constraints;
};

/** 走全局 ValidationPipe 实跑（复刻 main.ts 三开关），校验失败 → BadRequestException */
const pipeCheck = async (metatype: new () => object, plain: Record<string, unknown>) => {
  const pipe = new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
  });
  let caught: unknown;
  try {
    await pipe.transform(plain, { type: 'body', metatype });
  } catch (e) {
    caught = e;
  }
  return caught;
};

// ═══════════ ① CreateLedgerEntryDto · clientTs / occurredAtMs 毫秒边界 ═══════════

describe('S1-① CreateLedgerEntryDto 时间字段毫秒量级（复用 1e12~4.1e12，不另造秒值口径）', () => {
  it('🔴 clientTs=1（秒值/极小值）→ 校验不通过', async () => {
    const c = await constraintOf(baseCreate({ clientTs: 1 }), 'clientTs');
    expect(c).toBeDefined();
    expect(Object.values(c as Record<string, string>).join(' ')).toContain('毫秒');
  });

  it('🔴 clientTs=10 位 Unix 秒值 → 校验不通过且原因可读', async () => {
    const c = await constraintOf(baseCreate({ clientTs: 1_780_000_000 }), 'clientTs');
    expect(c).toBeDefined();
    expect(Object.values(c as Record<string, string>).join(' ')).toContain('毫秒');
  });

  it('正向对照：clientTs=13 位毫秒通过（含边界 MIN / MAX）', async () => {
    for (const good of [TS_MS, MIN_MS, MAX_MS, Date.now()]) {
      expect(await constraintOf(baseCreate({ clientTs: good }), 'clientTs')).toBeUndefined();
    }
  });

  it('边界四点：clientTs MIN-1 拒 / MAX+1 拒', async () => {
    expect(await constraintOf(baseCreate({ clientTs: MIN_MS - 1 }), 'clientTs')).toBeDefined();
    expect(await constraintOf(baseCreate({ clientTs: MAX_MS + 1 }), 'clientTs')).toBeDefined();
  });

  it('occurredAtMs 同样卡毫秒量级（秒值 → 不通过）', async () => {
    expect(await constraintOf(baseCreate({ occurredAtMs: 1_780_000_000 }), 'occurredAtMs')).toBeDefined();
    expect(await constraintOf(baseCreate({ occurredAtMs: TS_MS }), 'occurredAtMs')).toBeUndefined();
  });

  it('🔴 走全局 ValidationPipe：clientTs=1 → 真 400（非仅 constraint 非空）', async () => {
    const caught = await pipeCheck(CreateLedgerEntryDto as new () => object, {
      clientId: UUID_V4,
      direction: 'expense',
      amountCents: 3500,
      occurredAtMs: TS_MS,
      clientTs: 1,
    });
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).getStatus()).toBe(400);
    expect(JSON.stringify((caught as BadRequestException).getResponse())).toContain('毫秒');
  });
});

// ═══════════ ② direction 脏值 / 缺省 ═══════════

describe('S1-② direction 值域（复用 LEDGER_DIRECTIONS，禁静默默认方向）', () => {
  it('🔴 脏值（中文/"out"/数字）→ 400', async () => {
    const caught = await pipeCheck(CreateLedgerEntryDto as new () => object, {
      clientId: UUID_V4,
      direction: '支出',
      amountCents: 3500,
      occurredAtMs: TS_MS,
      clientTs: TS_MS,
    });
    expect(caught).toBeInstanceOf(BadRequestException);
    cCheck(await constraintOf(baseCreate({ direction: 'out' as never }), 'direction'));
    cCheck(await constraintOf(baseCreate({ direction: 1 as never }), 'direction'));
  });

  it('🔴 缺省 direction → 400（不许静默默认 expense）', async () => {
    const partial = {
      clientId: UUID_V4,
      amountCents: 3500,
      occurredAtMs: TS_MS,
      clientTs: TS_MS,
    };
    const caught = await pipeCheck(CreateLedgerEntryDto as new () => object, partial);
    expect(caught).toBeInstanceOf(BadRequestException);
  });

  it('正向对照：expense / income 通过', async () => {
    for (const d of ['expense', 'income']) {
      expect(await constraintOf(baseCreate({ direction: d as never }), 'direction')).toBeUndefined();
    }
  });

  it('amountCents 负数 → 400；0 合法', async () => {
    expect(await constraintOf(baseCreate({ amountCents: -1 }), 'amountCents')).toBeDefined();
    expect(await constraintOf(baseCreate({ amountCents: 0 }), 'amountCents')).toBeUndefined();
  });

  // D-4：上界锁死。字面量写死（不引实现常量），否则实现把上限改小测试会跟着变绿。
  it('🔴 D-4 金额上界 100_000_000 分（100 万元）：上限通过、+1 拒、2^32 拒', async () => {
    expect(await constraintOf(baseCreate({ amountCents: 100_000_000 }), 'amountCents')).toBeUndefined();
    const over = await constraintOf(baseCreate({ amountCents: 100_000_001 }), 'amountCents');
    expect(over).toBeDefined();
    expect(Object.values(over as Record<string, string>).join(' ')).toContain('超出可记账范围');
    // 2^32 = INT UNSIGNED 溢出值：以前会穿到 DB 变成「Out of range value …」500
    expect(await constraintOf(baseCreate({ amountCents: 4_294_967_296 }), 'amountCents')).toBeDefined();
  });

  it('🔴 D-4 上界口径与 normalize 同源（AMOUNT_MAX_CENTS 不许另造副本）', () => {
    expect(AMOUNT_MAX_CENTS).toBe(100_000_000);
  });

  it('🔴 走全局 ValidationPipe：amountCents 越界 → 真 400（不是穿到 DB 的 500）', async () => {
    const caught = await pipeCheck(CreateLedgerEntryDto as new () => object, {
      clientId: UUID_V4,
      direction: 'expense',
      amountCents: 4_294_967_296,
      occurredAtMs: TS_MS,
      clientTs: TS_MS,
    });
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).getStatus()).toBe(400);
  });

  it('clientId 非 uuid v4 → 400（脏 clientId 被拒）', async () => {
    expect(await constraintOf(baseCreate({ clientId: 'not-a-uuid' }), 'clientId')).toBeDefined();
    expect(await constraintOf(baseCreate({ clientId: UUID_V4 }), 'clientId')).toBeUndefined();
  });

  it('可选字段默认值：tzOffsetMin=480 / source=manual / parsePath=rule / asrChannel=none / categoryCode=other / agentDefId=ledger', async () => {
    const dto = plainToInstance(CreateLedgerEntryDto, {
      clientId: UUID_V4,
      direction: 'expense',
      amountCents: 3500,
      occurredAtMs: TS_MS,
      clientTs: TS_MS,
    });
    expect(dto.tzOffsetMin).toBe(480);
    expect(dto.source).toBe('manual');
    expect(dto.parsePath).toBe('rule');
    expect(dto.asrChannel).toBe('none');
    expect(dto.categoryCode).toBe('other');
    expect(dto.agentDefId).toBe('ledger');
    expect(await validate(dto)).toEqual([]);
  });

  it('枚举常量值域：source/parsePath/asrChannel 与 0032 对齐', () => {
    expect([...LEDGER_SOURCES]).toEqual(['voice', 'manual']);
    expect([...LEDGER_PARSE_PATHS]).toEqual(['rule', 'llm', 'manual']);
    expect([...LEDGER_ASR_CHANNELS]).toEqual(['self', 'none']);
  });
});

function cCheck(c: Record<string, string> | undefined) {
  expect(c).toBeDefined();
  expect(Object.values(c as Record<string, string>).join(' ')).toContain('direction');
}

// ═══════════ ②′ `339` 4 个字符串字段长度上限（DTO 主防线） ═══════════
//
// 缺陷复现：原 DTO 只有 @IsString()，超长值穿到 varchar 列 → MySQL 1406
// （`Data too long for column 'note'`）→ 全局过滤器透出成 5xx + DB 原文。
// 本组用例锁「超限 → 400」；service 侧 1406 兜底另见 ledger-entries.service.spec.ts。
//
// 🔴 边界字面量写死（30/255/64/32，不引实现常量）—— 与 D-4 金额用例同纪律：
//    测试引实现常量时，实现把上限改小测试会跟着变绿，自证绿不是护栏。

describe('S1-②′ · `339` 字符串字段长度上限：超限 → 400', () => {
  it('🔴 note 上限 30 字（产品口径 `337`，非列宽 60）：30 通过 / 31 拒', async () => {
    expect(await constraintOf(baseCreate({ note: 'a'.repeat(30) }), 'note')).toBeUndefined();
    const c = await constraintOf(baseCreate({ note: 'a'.repeat(31) }), 'note');
    expect(c).toBeDefined();
    expect(Object.values(c as Record<string, string>).join(' ')).toContain('30');
  });

  it('🔴 rawText 上限 255：255 通过 / 256 拒', async () => {
    expect(await constraintOf(baseCreate({ rawText: 'a'.repeat(255) }), 'rawText')).toBeUndefined();
    expect(await constraintOf(baseCreate({ rawText: 'a'.repeat(256) }), 'rawText')).toBeDefined();
  });

  it('🔴 modelId 上限 64：64 通过 / 65 拒', async () => {
    expect(await constraintOf(baseCreate({ modelId: 'a'.repeat(64) }), 'modelId')).toBeUndefined();
    expect(await constraintOf(baseCreate({ modelId: 'a'.repeat(65) }), 'modelId')).toBeDefined();
  });

  it('🔴 agentDefId 上限 32：32 通过 / 33 拒', async () => {
    expect(await constraintOf(baseCreate({ agentDefId: 'a'.repeat(32) }), 'agentDefId')).toBeUndefined();
    expect(await constraintOf(baseCreate({ agentDefId: 'a'.repeat(33) }), 'agentDefId')).toBeDefined();
  });

  it('🔴 走全局 ValidationPipe：note 31 字 → 真 400（不是穿到 DB 的 5xx）', async () => {
    const caught = await pipeCheck(CreateLedgerEntryDto as new () => object, {
      clientId: UUID_V4,
      direction: 'expense',
      amountCents: 3500,
      occurredAtMs: TS_MS,
      clientTs: TS_MS,
      note: 'a'.repeat(31),
    });
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).getStatus()).toBe(400);
  });

  it('🔴 上限 ≤ 列宽（同源守门）：任何人把 @MaxLength 调到列宽之上立刻红', () => {
    const cols = getMetadataArgsStorage().columns.filter((c) => c.target === LedgerEntry);
    const lengthOf = (prop: string) =>
      cols.find((c) => c.propertyName === prop)?.options.length as number | undefined;

    // 列宽镜像 0032（note 列 60 > 业务上限 30，是**留余量**，不是可用空间）
    expect(lengthOf('note')).toBe(60);
    expect(lengthOf('rawText')).toBe(255);
    expect(lengthOf('modelId')).toBe(64);
    expect(lengthOf('agentDefId')).toBe(32);
    // DTO 上限不得高于列宽，否则又会出现「DTO 放行 → DB 1406 → 5xx」
    expect(LEDGER_FIELD_MAX.note).toBeLessThanOrEqual(lengthOf('note')!);
    expect(LEDGER_FIELD_MAX.rawText).toBeLessThanOrEqual(lengthOf('rawText')!);
    expect(LEDGER_FIELD_MAX.modelId).toBeLessThanOrEqual(lengthOf('modelId')!);
    expect(LEDGER_FIELD_MAX.agentDefId).toBeLessThanOrEqual(lengthOf('agentDefId')!);
  });

  it('🔴 note 上限与 normalize 生成上限同值（否则服务端自生成 30/60 会被自己拒）', () => {
    expect(NOTE_MAX_CHARS).toBe(LEDGER_FIELD_MAX.note);
    expect(NOTE_MAX_CHARS).toBe(30);
  });
});

// ═══════════ ③ ListEntriesQueryDto.limit 越界 ═══════════

describe('S1-③ ListEntriesQueryDto 分页边界', () => {
  it('🔴 limit=101 → 400（@Max(100)）', async () => {
    const c = await constraintOf(plainToInstance(ListEntriesQueryDto, { limit: 101 }), 'limit');
    expect(c).toBeDefined();
  });

  it('limit=0 / 负数 → 400', async () => {
    expect(await constraintOf(plainToInstance(ListEntriesQueryDto, { limit: 0 }), 'limit')).toBeDefined();
    expect(await constraintOf(plainToInstance(ListEntriesQueryDto, { limit: -1 }), 'limit')).toBeDefined();
  });

  it('默认值：limit=20 / offset=0', () => {
    const dto = plainToInstance(ListEntriesQueryDto, {});
    expect(dto.limit).toBe(20);
    expect(dto.offset).toBe(0);
  });

  it('fromMs/toMs 毫秒量级校验；direction 脏值 → 400', async () => {
    expect(
      await constraintOf(plainToInstance(ListEntriesQueryDto, { fromMs: 1_780_000_000 }), 'fromMs'),
    ).toBeDefined();
    expect(
      await constraintOf(plainToInstance(ListEntriesQueryDto, { fromMs: TS_MS, toMs: TS_MS }), 'fromMs'),
    ).toBeUndefined();
    expect(
      await constraintOf(plainToInstance(ListEntriesQueryDto, { direction: '支出' }), 'direction'),
    ).toBeDefined();
  });
});

// ═══════════ ④ LedgerSummaryQueryDto 时间范围 / groupBy ═══════════

describe('S1-④ LedgerSummaryQueryDto 范围与分组', () => {
  const valid = { fromMs: TS_MS - 86_400_000, toMs: TS_MS };

  it('🔴 fromMs > toMs → 400（自定义类级校验）', async () => {
    const errors = await validate(
      plainToInstance(LedgerSummaryQueryDto, { fromMs: TS_MS, toMs: TS_MS - 1 }),
    );
    expect(errors.length).toBeGreaterThan(0);
  });

  it('fromMs == toMs 合法；fromMs < toMs 合法', async () => {
    expect(await validate(plainToInstance(LedgerSummaryQueryDto, { fromMs: TS_MS, toMs: TS_MS }))).toEqual([]);
    expect(await validate(plainToInstance(LedgerSummaryQueryDto, valid))).toEqual([]);
  });

  it('groupBy 越界（day）→ 400；category/period 合法', async () => {
    expect(
      await constraintOf(plainToInstance(LedgerSummaryQueryDto, { ...valid, groupBy: 'day' }), 'groupBy'),
    ).toBeDefined();
    expect(
      await constraintOf(plainToInstance(LedgerSummaryQueryDto, { ...valid, groupBy: 'category' }), 'groupBy'),
    ).toBeUndefined();
    expect(
      await constraintOf(plainToInstance(LedgerSummaryQueryDto, { ...valid, groupBy: 'period' }), 'groupBy'),
    ).toBeUndefined();
  });

  it('fromMs/toMs 必填且毫秒量级', async () => {
    expect(await constraintOf(plainToInstance(LedgerSummaryQueryDto, {}), 'fromMs')).toBeDefined();
    expect(
      await constraintOf(plainToInstance(LedgerSummaryQueryDto, { fromMs: 1_780_000_000, toMs: TS_MS }), 'fromMs'),
    ).toBeDefined();
  });

  it('默认值：groupBy=category / tzOffsetMin=480', () => {
    const dto = plainToInstance(LedgerSummaryQueryDto, valid);
    expect(dto.groupBy).toBe('category');
    expect(dto.tzOffsetMin).toBe(480);
  });
});
