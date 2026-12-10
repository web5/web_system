/**
 * dict-ledger-category.spec.ts —— L-2-B 内置字典 ledger_category（TDD 红→绿）
 *
 * 覆盖 305-V20：builtin=true；字段含 direction enum(['expense','income'])；
 * seed 10 code（现盘 ledger-normalize.ts:19-31 字面：fun/edu 非 entertainment/education）；
 * 仅零 item 时插一次、幂等不覆盖人工改动。
 */
import { DictService } from './dict.service';

function makeRepo(rows: any[] = []) {
  return {
    rows,
    find: jest.fn(async (opt?: any) => rows.filter((r) => matches(r, opt?.where))),
    findOne: jest.fn(async (opt?: any) => rows.find((r) => matches(r, opt?.where)) ?? null),
    count: jest.fn(async (opt?: any) => rows.filter((r) => matches(r, opt?.where)).length),
    create: jest.fn((v: any) => ({ ...v })),
    save: jest.fn(async (v: any) => {
      const list = Array.isArray(v) ? v : [v];
      rows.push(...list);
      return v;
    }),
    delete: jest.fn(async () => ({ affected: 0 })),
    remove: jest.fn(async () => ({ ok: true })),
  };
}
const matches = (row: any, where?: Record<string, any>) =>
  !where || Object.entries(where).every(([k, v]) => row[k] === v);

function build(seed: { types?: any[]; fields?: any[]; items?: any[] } = {}) {
  const typeRepo = makeRepo(seed.types ?? []);
  const fieldRepo = makeRepo(seed.fields ?? []);
  const itemRepo = makeRepo(seed.items ?? []);
  return { svc: new DictService(typeRepo as any, fieldRepo as any, itemRepo as any), typeRepo, fieldRepo, itemRepo };
}

const EXPECTED_CODES = [
  'food', 'transport', 'shopping', 'home', 'fun', 'medical', 'edu', 'social', 'other', 'salary',
];
const LABELS: Record<string, string> = {
  food: '餐饮', transport: '交通', shopping: '购物', home: '居家', fun: '娱乐',
  medical: '医疗', edu: '教育', social: '人情', other: '其他', salary: '工资',
};

describe('L-2-B · 305-V20 ledger_category 内置字典', () => {
  it('🔴 ensureBuiltin 创建 builtin=true 的 ledger_category，字段含 direction enum', async () => {
    const { svc, typeRepo, fieldRepo } = build();
    await svc.ensureBuiltin();

    const type = typeRepo.rows.find((t: any) => t.code === 'ledger_category');
    expect(type).toBeDefined();
    expect(type.builtin).toBe(true);
    expect(type.enabled).toBe(true);

    const dir = fieldRepo.rows.find((f: any) => f.typeCode === 'ledger_category' && f.name === 'direction');
    expect(dir).toBeDefined();
    expect(dir.type).toBe('enum');
    expect(dir.options).toEqual(['expense', 'income']);
  });

  it('🔴 seed 10 code 与现盘常量一致（fun/edu 字面）；salary=income，其余=expense', async () => {
    const { svc, itemRepo } = build();
    await svc.ensureBuiltin();

    const items = itemRepo.rows.filter((i: any) => i.typeCode === 'ledger_category');
    expect(items).toHaveLength(10);
    expect(items.map((i: any) => i.value).sort()).toEqual([...EXPECTED_CODES].sort());
    for (const it of items) {
      expect(it.label).toBe(LABELS[it.value]);
      expect(it.attrs.direction).toBe(it.value === 'salary' ? 'income' : 'expense');
      expect(it.enabled).toBe(true);
    }
    expect(items.some((i: any) => i.value === 'entertainment' || i.value === 'education')).toBe(false);
  });

  it('🔴 幂等：连续执行两次不重复插入 seed', async () => {
    const { svc, itemRepo } = build();
    await svc.ensureBuiltin();
    const after1 = itemRepo.rows.filter((i: any) => i.typeCode === 'ledger_category').length;
    await svc.ensureBuiltin();
    const after2 = itemRepo.rows.filter((i: any) => i.typeCode === 'ledger_category').length;

    expect(after1).toBe(10);
    expect(after2).toBe(10);
  });

  it('🔴 已有 item 时不覆盖人工改动（非零 item 不插 seed）', async () => {
    const { svc, itemRepo } = build({
      items: [{ typeCode: 'ledger_category', value: 'food', label: '我改过的餐饮', attrs: { direction: 'expense' }, enabled: true }],
    });
    await svc.ensureBuiltin();

    const items = itemRepo.rows.filter((i: any) => i.typeCode === 'ledger_category');
    expect(items).toHaveLength(1);
    expect(items[0].label).toBe('我改过的餐饮');
  });
});
