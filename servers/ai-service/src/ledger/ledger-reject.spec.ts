/**
 * ledger-reject.spec.ts —— 记账 M0 · **拒收链路**单测（S5 修复轮新增）
 *
 * 覆盖两条盲测 P0 的前置拦截点（**纯单测，不起 HTTP 服务**；HTTP 状态另由真链路复验）：
 *
 * | 缺陷 | 层 | 断言 |
 * |---|---|---|
 * | RC-2 `clientTs=0` 未拦 | DTO（`class-validator`） | `0` / 负数 / 非整数 → 校验不通过（HTTP 层即 400） |
 * | RC-3 `record` + `entries:[]` | service 前置校验 | 抛 `entries_empty`，且码表映射 **400** |
 * | A3 `clientTs` 量级不设下限（2026-12-07 用户拍板） | DTO（`class-validator`） | 10 位 Unix **秒**值（`1.78e9`）→ 400 且原因可读；13 位 **毫秒**（`1.79e12`）→ 通过 |
 *
 * 🔴 为什么要单独一个文件：`ledger-normalize.spec.ts` 只测零依赖纯函数；本文件要引 Nest DTO /
 *    service / controller 常量，依赖面不同，混在一起会让纯函数用例被框架依赖拖累。
 */
import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { LEDGER_ERROR_HTTP_STATUS, LEDGER_ERROR_MESSAGES } from './ledger-errors';
import { LedgerNormalizeError } from './ledger-normalize';
import { LedgerService } from './ledger.service';
import { NormalizeLedgerDto } from './dto/normalize-ledger.dto';

const TZ = 480;
/** 2026-12-07 12:27 本地（与 `82` §3.2 主食基准同源） */
const CLIENT_TS = Date.UTC(2026, 11, 7, 12, 27) - TZ * 60_000;

const buildDto = (over: Partial<NormalizeLedgerDto> = {}): NormalizeLedgerDto =>
  plainToInstance(NormalizeLedgerDto, {
    agentJson: '{"intent":"record","entries":[]}',
    clientTs: CLIENT_TS,
    tzOffsetMin: TZ,
    ...over,
  });

/** 返回某个属性的校验失败信息（无失败则 undefined） */
const constraintOf = async (
  dto: NormalizeLedgerDto,
  property: string,
): Promise<Record<string, string> | undefined> => {
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: false });
  return errors.find((e) => e.property === property)?.constraints;
};

// ═══════════ RC-2（盲测 2026-12-07）· `clientTs` 必须为正整数 ═══════════

describe('RC-2 · clientTs 必须为**正整数**（0 / 负数 / 非整数一律 400）', () => {
  it('🔴 0 必须被拦（盲测实测曾 200 且落 1970-01-01 + future=true）', async () => {
    const c = await constraintOf(buildDto({ clientTs: 0 }), 'clientTs');
    expect(c).toBeDefined();
    expect(Object.values(c as Record<string, string>).join(' ')).toContain('clientTs');
  });

  it('负数 / 非整数 / 非数字 同样被拦', async () => {
    for (const bad of [-1, -1_000, 1.5, '1796020800000' as unknown as number]) {
      const c = await constraintOf(buildDto({ clientTs: bad }), 'clientTs');
      expect({ bad, rejected: c !== undefined }).toEqual({ bad, rejected: true });
    }
  });

  it('正向对照：**13 位毫秒**合法（`1ms` 那条已作废 —— A3 把下界抬到 `1e12`，见下节）', async () => {
    expect(await constraintOf(buildDto({ clientTs: CLIENT_TS }), 'clientTs')).toBeUndefined();
    expect(
      await constraintOf(buildDto({ clientTs: 1_796_626_800_000 }), 'clientTs'),
    ).toBeUndefined();
  });
});

// ═══════════ A3（2026-12-07 用户拍板「按建议来」）· `clientTs` 量级边界 ═══════════
/**
 * 为什么卡量级：`clientTs` 是归一化里**唯一的「现在」**（`82` §3.2）。
 * 10 位 Unix **秒**值（如 `1780000000`）一旦被当毫秒用，`occurredAtMs` 落 1970-01-21 一带，
 * 而 `warnings` 与正常请求**逐字相同**（零信号）⇒ 静默错日。
 *
 * 🔴 断言里的边界值**故意写死字面量、不引 DTO 常量**：若测试引用实现的常量，
 *    实现把 `1e12` 改成 `1e9` 测试会跟着变绿 —— 那是自证绿，不是护栏。
 *    真源 = `108` §A3（`@Min(1e12) @Max(4.1e12)`）。
 */
describe('A3 · clientTs 量级边界（10 位秒值 ⇒ 400；13 位毫秒 ⇒ 通过）', () => {
  const MIN_MS = 1_000_000_000_000; // 2001-09-09T01:46:40Z
  const MAX_MS = 4_100_000_000_000; // 2099-12-03T16:53:20Z

  it('🔴 10 位秒值必须被拦，且**原因可读**（含「毫秒」二字，不是笼统 400）', async () => {
    const tenDigitSamples = [
      1_780_000_000, // 2026-05-28 附近（典型「秒」量级）
      1_796_626_800, // 本单真实请求 1796626800000 的「去掉三位」形态
      1_796_655_600, // 同上（另一条真实样本 1796655600000）
      Math.floor(Date.now() / 1000), // 端侧若写 Math.floor(Date.now()/1000)
    ];
    for (const bad of tenDigitSamples) {
      const c = await constraintOf(buildDto({ clientTs: bad }), 'clientTs');
      expect({ bad, rejected: c !== undefined }).toEqual({ bad, rejected: true });
      const text = Object.values(c as Record<string, string>).join(' ');
      expect({ bad, hasMsWord: text.includes('毫秒') }).toEqual({ bad, hasMsWord: true });
    }
  });

  it('🔴 反证：10 位值若被当毫秒用，确实落 1970（这就是必须拒的理由）', () => {
    expect(new Date(1_780_000_000).getUTCFullYear()).toBe(1970);
    expect(new Date(1_796_626_800_000).getUTCFullYear()).toBe(2026);
  });

  it('正向对照：13 位合法毫秒通过（含 `Date.now()` 与真实日志样本）', async () => {
    for (const good of [CLIENT_TS, Date.now(), 1_796_626_800_000, 1_796_655_600_000]) {
      expect({ good, rejected: await constraintOf(buildDto({ clientTs: good }), 'clientTs') }).toEqual({
        good,
        rejected: undefined,
      });
    }
  });

  it('边界四点：`MIN-1` 拒 / `MIN` 过 / `MAX` 过 / `MAX+1` 拒', async () => {
    expect(await constraintOf(buildDto({ clientTs: MIN_MS - 1 }), 'clientTs')).toBeDefined();
    expect(await constraintOf(buildDto({ clientTs: MIN_MS }), 'clientTs')).toBeUndefined();
    expect(await constraintOf(buildDto({ clientTs: MAX_MS }), 'clientTs')).toBeUndefined();
    expect(await constraintOf(buildDto({ clientTs: MAX_MS + 1 }), 'clientTs')).toBeDefined();
  });

  it('`0` / 负数仍被拦（A3 下界严格包含旧 `@Min(1)`：能力零损失、不得回退）', async () => {
    for (const bad of [0, -1]) {
      const c = await constraintOf(buildDto({ clientTs: bad }), 'clientTs');
      expect({ bad, rejected: c !== undefined }).toEqual({ bad, rejected: true });
    }
  });

  it('🔴 走**全局 ValidationPipe** 实跑：10 位秒值 ⇒ 真 400（不只是「constraint 非空」）', async () => {
    // 复刻 `main.ts:29-35` 的三开关；DTO 校验失败由 ValidationPipe 抛 BadRequestException ⇒ 400
    const pipe = new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    });
    const meta = { type: 'body' as const, metatype: NormalizeLedgerDto };
    const body = {
      agentJson: '{"intent":"record","entries":[]}',
      clientTs: 1_780_000_000, // ← 10 位秒值
      tzOffsetMin: TZ,
    };
    let caught: unknown;
    try {
      await pipe.transform(body, meta);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).getStatus()).toBe(400);
    expect(JSON.stringify((caught as BadRequestException).getResponse())).toContain('毫秒');
  });
});

// ═══════════ RC-3（盲测 2026-12-07）· record/multi 却 0 笔 → 400 entries_empty ═══════════

describe('RC-3 · intent=record|multi 且 entries 为空数组 → 拒收 entries_empty（400）', () => {
  const service = new LedgerService();

  const expectCode = async (
    dto: Partial<NormalizeLedgerDto>,
    code: string,
  ): Promise<void> => {
    let caught: unknown;
    try {
      await service.normalize(buildDto(dto), 'test-user');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(LedgerNormalizeError);
    expect((caught as LedgerNormalizeError).code).toBe(code);
  };

  it('🔴 record + entries:[] → entries_empty（盲测实测曾 200 + 0 行空卡 + warnings=[]）', async () => {
    await expectCode({ agentJson: { intent: 'record', entries: [] }, clientTs: CLIENT_TS }, 'entries_empty');
  });

  it('record + entries 缺失（undefined）→ 同样 entries_empty', async () => {
    await expectCode({ agentJson: { intent: 'record' }, clientTs: CLIENT_TS }, 'entries_empty');
  });

  it('🔴 multi + entries:[] → entries_empty（multi 也走确认卡，0 笔同属非法输出）', async () => {
    await expectCode({ agentJson: { intent: 'multi', entries: [] }, clientTs: CLIENT_TS }, 'entries_empty');
  });

  it('码表：entries_empty → HTTP 400，且有可展示文案', () => {
    expect(LEDGER_ERROR_HTTP_STATUS.entries_empty).toBe(400);
    expect(LEDGER_ERROR_MESSAGES.entries_empty.length).toBeGreaterThan(0);
  });

  it('正向对照：query + entries:[] 合法（查询没有明细笔数，不拒收）', async () => {
    const dto = buildDto({
      agentJson: { intent: 'query', entries: [], query_range: 'this_month' },
      clientTs: CLIENT_TS,
    });
    const r = await service.normalize(dto, 'test-user');
    expect(r.draft.intent).toBe('query');
    expect(r.draft.entries).toEqual([]);
  });

  it('正向对照：record 一笔完整 → 正常归一化，金额不变（拒收不得误伤正常单）', async () => {
    const dto = buildDto({
      agentJson: {
        intent: 'record',
        entries: [{ direction: 'expense', amount_cents: 3500, category_code: 'food' }],
      },
      clientTs: CLIENT_TS,
    });
    const r = await service.normalize(dto, 'test-user');
    expect(r.draft.intent).toBe('record');
    expect(r.draft.entries[0].amountCents).toBe(3500);
  });
});
