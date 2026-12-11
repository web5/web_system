/**
 * 聪明度评分模型（spec fangcun-smartness）。
 *
 * 三条硬规则（全部有单测钉住）：
 *   ① 总分是**加权和** → 每个维度的贡献可以精确算成「总分点」，不需要近似；
 *   ② **缺数据不扣分**：没有样本的子项退出分母、同维权重重归一；整维没数据则该维退出总分；
 *   ③ 变化 <2 分不报、基线 <3 天不给 Δ —— 不制造虚假趋势。
 *
 * 口径版本：修改权重/地板值必须升 `SCORE_MODEL_VERSION`，历史快照按旧版本保留（不重算）。
 */

export const SCORE_MODEL_VERSION = 'v1';

export type DimId = 'index' | 'evidence' | 'memory' | 'draft' | 'stability';

export type SubId =
  | 'recall5'
  | 'contextPrecision'
  | 'adoption'
  | 'freshness'
  | 'citationOk'
  | 'hallucination'
  | 'dataToolOk'
  | 'memoryHit'
  | 'clarification'
  | 'rephrase'
  | 'retention'
  | 'undoRate'
  | 'citationKept'
  | 'turnOk'
  | 'toolFail'
  | 'latency';

export interface SubSpec {
  id: SubId;
  label: string;
  weight: number;
  /** 得分 0 的原始值 */
  floor: number;
  /** 得分 100 的原始值（lower 方向时 target < floor） */
  target: number;
  direction: 'higher' | 'lower';
  /** 原始值单位说明（给 UI） */
  unit?: string;
}

export interface DimSpec {
  id: DimId;
  label: string;
  /** 用户话术 */
  plain: string;
  weight: number;
  subs: SubSpec[];
}

export const DIMENSIONS: DimSpec[] = [
  {
    id: 'index',
    label: '找得到',
    plain: '我要的东西它找得出来',
    weight: 25,
    subs: [
      { id: 'recall5', label: '前 5 条里对的', weight: 35, floor: 0.4, target: 0.85, direction: 'higher', unit: '%' },
      { id: 'contextPrecision', label: '给的有用占比', weight: 25, floor: 0.4, target: 0.8, direction: 'higher', unit: '%' },
      { id: 'adoption', label: '搜到被用上', weight: 25, floor: 0.2, target: 0.6, direction: 'higher', unit: '%' },
      { id: 'freshness', label: '改完能马上搜到', weight: 15, floor: 0.5, target: 0.95, direction: 'higher', unit: '%' },
    ],
  },
  {
    id: 'evidence',
    label: '答得准',
    plain: '数字有出处、不是编的',
    weight: 25,
    subs: [
      { id: 'citationOk', label: '引用可回查', weight: 40, floor: 0.6, target: 0.95, direction: 'higher', unit: '%' },
      { id: 'hallucination', label: '编造引用（越少越好）', weight: 30, floor: 0.1, target: 0, direction: 'lower', unit: '%' },
      { id: 'dataToolOk', label: '行情工具成功率', weight: 30, floor: 0.6, target: 0.95, direction: 'higher', unit: '%' },
    ],
  },
  {
    id: 'memory',
    label: '记得住',
    plain: '它记得我说过的口径',
    weight: 15,
    subs: [
      { id: 'memoryHit', label: '记忆被用上', weight: 40, floor: 0.2, target: 0.6, direction: 'higher', unit: '%' },
      { id: 'clarification', label: '澄清轮次（越少越好）', weight: 30, floor: 2, target: 0, direction: 'lower', unit: '轮' },
      { id: 'rephrase', label: '用户复述（越少越好）', weight: 30, floor: 0.5, target: 0.1, direction: 'lower', unit: '%' },
    ],
  },
  {
    id: 'draft',
    label: '少返工',
    plain: '第一版就差不多能用',
    weight: 25,
    subs: [
      { id: 'retention', label: '首稿保留', weight: 50, floor: 0.4, target: 0.85, direction: 'higher', unit: '%' },
      { id: 'undoRate', label: '撤销（越少越好）', weight: 25, floor: 0.3, target: 0.05, direction: 'lower', unit: '%' },
      { id: 'citationKept', label: '引用被留下', weight: 25, floor: 0.4, target: 0.85, direction: 'higher', unit: '%' },
    ],
  },
  {
    id: 'stability',
    label: '不中断',
    plain: '别动不动卡/失败',
    weight: 10,
    subs: [
      { id: 'turnOk', label: '回合成功率', weight: 50, floor: 0.7, target: 0.98, direction: 'higher', unit: '%' },
      { id: 'toolFail', label: '工具失败率（越少越好）', weight: 30, floor: 0.1, target: 0.01, direction: 'lower', unit: '%' },
      { id: 'latency', label: '检索 p95（越少越好）', weight: 20, floor: 3000, target: 800, direction: 'lower', unit: 'ms' },
    ],
  },
];

export function dimById(id: DimId): DimSpec {
  const hit = DIMENSIONS.find((d) => d.id === id);
  if (!hit) throw new Error(`未知维度：${id}`);
  return hit;
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

/** 子项原始值 → 0..100（floor/target 由 spec 定义，方向明确） */
export function normalizeSub(spec: SubSpec, raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  const span = spec.target - spec.floor;
  if (span === 0) return 100;
  return clamp01((raw - spec.floor) / span) * 100;
}

export interface DimScoreResult {
  score: number | null;
  /** 实际参与计算的子项（缺数据的已退出分母） */
  used: Array<{ id: SubId; score: number }>;
  skipped: SubId[];
}

/** 维度分：子项按权重加权；全部缺数据 → null（整维退出总分） */
export function scoreDimension(
  dim: DimSpec,
  raw: Partial<Record<SubId, number | null | undefined>>,
): DimScoreResult {
  const used: Array<{ id: SubId; score: number }> = [];
  const skipped: SubId[] = [];
  let sum = 0;
  let weightSum = 0;
  for (const sub of dim.subs) {
    const normalized = normalizeSub(sub, raw[sub.id]);
    if (normalized === null) {
      skipped.push(sub.id);
      continue;
    }
    used.push({ id: sub.id, score: normalized });
    sum += normalized * sub.weight;
    weightSum += sub.weight;
  }
  if (weightSum === 0) return { score: null, used, skipped };
  return { score: sum / weightSum, used, skipped };
}

export interface TotalScoreResult {
  score: number | null;
  /** 参与计算的维数 / 总维数（口径，如 3/5） */
  scope: string;
  computed: DimId[];
  skipped: DimId[];
  /** 参与计算的权重和（缺维时 <100，用于把贡献折算回 0–100 的总分尺度） */
  weightSum: number;
  /** 各维对总分的贡献（已按 weightSum 归一，**求和 = 总分**） */
  parts: Array<{ id: DimId; score: number; weight: number; points: number }>;
}

/** 总分：缺维度的权重重归一（不是按 0 分算） */
export function scoreTotal(dims: Partial<Record<DimId, number | null>>): TotalScoreResult {
  const computed: DimId[] = [];
  const skipped: DimId[] = [];
  const parts: Array<{ id: DimId; score: number; weight: number; points: number }> = [];
  let sum = 0;
  let weightSum = 0;
  for (const dim of DIMENSIONS) {
    const score = dims[dim.id];
    if (score === null || score === undefined || !Number.isFinite(score)) {
      skipped.push(dim.id);
      continue;
    }
    computed.push(dim.id);
    sum += score * dim.weight;
    weightSum += dim.weight;
  }
  const total = weightSum > 0 ? sum / weightSum : null;
  for (const dim of DIMENSIONS) {
    const score = dims[dim.id];
    if (score === null || score === undefined || !Number.isFinite(score)) continue;
    // 归一后的点数：Σ points = 总分（缺维时也成立，这才是"精确拆解"）
    parts.push({ id: dim.id, score, weight: dim.weight, points: weightSum > 0 ? (score * dim.weight) / weightSum : 0 });
  }
  return {
    score: total,
    scope: `${computed.length}/${DIMENSIONS.length}`,
    computed,
    skipped,
    weightSum,
    parts,
  };
}

/**
 * 精确拆解：因为总分是加权和，某维变化对总分的贡献就是「权重 × Δ维分 / 100」，
 * 不需要 Shapley 之类近似。
 */
export function contribution(
  dim: DimSpec,
  current: number | null,
  baseline: number | null,
  weightSum = 100,
): number | null {
  if (current === null || baseline === null) return null;
  // 先把 Δ 收到 0.1 再算贡献：否则 84.3−62.1=22.199999… 会把 5.55 舍成 5.5（与卡片显示不一致）
  const delta = Math.round((current - baseline) * 10) / 10;
  const raw = (delta * dim.weight) / Math.max(1, weightSum);
  return Math.round(raw * 10) / 10;
}

/** 噪音抑制：|Δ| < 2 分或样本 <5 → 不给趋势 */
export function shouldReportDelta(delta: number | null, samples: number): boolean {
  if (delta === null || !Number.isFinite(delta)) return false;
  return samples >= 5 && Math.abs(delta) >= 2;
}

export function deltaLabel(delta: number | null, samples: number): string {
  if (delta === null) return '基线积累中';
  if (samples < 5) return '样本不足';
  if (!shouldReportDelta(delta, samples)) return '基本持平';
  return delta > 0 ? `▲ ${delta.toFixed(1)}` : `▼ ${Math.abs(delta).toFixed(1)}`;
}

/** 基线：7 日内中位数（只取有数据的点） */
export function median(values: Array<number | null>): number | null {
  const nums = values.filter((v): v is number => v !== null && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 0 ? (nums[mid - 1] + nums[mid]) / 2 : nums[mid];
}
