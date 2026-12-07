/**
 * ledger-reject.spec.ts —— 记账 M0 · **拒收链路**单测（S5 修复轮新增）
 *
 * 覆盖两条盲测 P0 的前置拦截点（**纯单测，不起 HTTP 服务**；HTTP 状态另由真链路复验）：
 *
 * | 缺陷 | 层 | 断言 |
 * |---|---|---|
 * | RC-2 `clientTs=0` 未拦 | DTO（`class-validator`） | `0` / 负数 / 非整数 → 校验不通过（HTTP 层即 400） |
 * | RC-3 `record` + `entries:[]` | service 前置校验 | 抛 `entries_empty`，且码表映射 **400** |
 *
 * 🔴 为什么要单独一个文件：`ledger-normalize.spec.ts` 只测零依赖纯函数；本文件要引 Nest DTO /
 *    service / controller 常量，依赖面不同，混在一起会让纯函数用例被框架依赖拖累。
 */
import 'reflect-metadata';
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

  it('正向对照：正整数合法（含 1ms，只要求 > 0）', async () => {
    expect(await constraintOf(buildDto({ clientTs: 1 }), 'clientTs')).toBeUndefined();
    expect(await constraintOf(buildDto({ clientTs: CLIENT_TS }), 'clientTs')).toBeUndefined();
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
