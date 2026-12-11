import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * 自建评测集（spec fangcun-index-evaluation FR-1~FR-5 / A-7）。
 *
 * 用户不标注 —— 用户不知道该标什么，也不该被要求标。题从语料里长出来：
 *   ① 分层抽样（每文件 ≤2 块，最多 N 块）
 *   ② 只给「标题 + 章节 + 首 200 字」让模型出题（不给全文，逼它像用户说话）
 *   ③ 反向校验：把 gold 块单独给模型，判断「能不能答」，不能答就丢
 *   ④ 去泄漏：query 与 gold 块 3-gram 重叠 >40% 判"抄原文"，打回
 *   ⑤ 版本化：语料 hash 变了才重出题，否则只重跑判分（零模型成本）
 *
 * 模型调用通过 `ask` 注入：测试用桩，产品用真实通道；本文件不碰网络。
 */

export type EvalIntent = 'find_doc' | 'find_fact' | 'find_compare' | 'find_prior';

export interface EvalItem {
  id: string;
  query: string;
  intent: EvalIntent;
  goldPath: string;
  goldChunkId: number;
  mustTerms: string[];
  corpusHash: string;
}

export interface GenerateOptions {
  /** 模型调用（返回原始文本，期望 JSON）；注入以便测试 */
  ask: (prompt: string) => Promise<string>;
  /** 最多生成多少条（默认 60） */
  maxItems?: number;
  /** 每文件最多取几块（默认 2） */
  perFile?: number;
  /** 模型调用次数上限（默认 maxItems * 4，成本闸门） */
  maxCalls?: number;
  /** 总时长上限（默认 150s）：网络挂起时整体止损，已生成的题照常返回 */
  deadlineMs?: number;
  /** 当前语料 hash（写进每条 item） */
  corpusHash: string;
}

export type DropReason = 'unparsable' | 'unanswerable' | 'leaked' | 'duplicate' | 'budget';

export interface GenerateResult {
  items: EvalItem[];
  /** 被丢弃的明细（诚实口径：报告要同时给分母） */
  dropped: Array<{ reason: DropReason; detail: string }>;
  /** 按原因汇总（UI/工具一眼看出"卡在哪一步"） */
  droppedByReason: Record<DropReason, number>;
  calls: number;
}

interface SampledChunk {
  chunkId: number;
  path: string;
  headingPath: string;
  text: string;
}

/** 语料指纹：路径 + 内容 sha 的排序哈希（语料变 >5% 才值得重新出题） */
export function corpusHashOf(db: DatabaseSync): string {
  const rows = db.prepare("SELECT path, sha256 FROM files WHERE text_status = 'indexed' ORDER BY path").all() as Array<{
    path: string;
    sha256: string;
  }>;
  const h = createHash('sha256');
  for (const r of rows) h.update(`${r.path}|${r.sha256}\n`);
  return h.digest('hex');
}

/** 确定性分层抽样：按文件轮转取块（不用 RANDOM()，保证同语料同题面） */
export function sampleChunks(db: DatabaseSync, maxItems: number, perFile: number): SampledChunk[] {
  const rows = db
    .prepare(
      `SELECT c.id, c.heading_path, c.text, f.path AS path
       FROM chunks c JOIN files f ON f.id = c.file_id
       WHERE f.text_status = 'indexed'
       ORDER BY f.path, c.ordinal`,
    )
    .all() as Array<{ id: number; heading_path: string; text: string; path: string }>;
  const per = new Map<string, number>();
  const out: SampledChunk[] = [];
  for (const r of rows) {
    const used = per.get(r.path) ?? 0;
    if (used >= perFile) continue;
    if (String(r.text).trim().length < 40) continue; // 太短的块出不了好题
    per.set(r.path, used + 1);
    out.push({ chunkId: Number(r.id), path: String(r.path), headingPath: String(r.heading_path), text: String(r.text) });
    if (out.length >= maxItems) break;
  }
  return out;
}

/** 3-gram 重叠率（去泄漏用） */
export function trigramOverlap(a: string, b: string): number {
  const grams = (s: string): Set<string> => {
    const clean = s.replace(/[\s\p{P}]+/gu, '');
    const set = new Set<string>();
    for (let i = 0; i + 3 <= clean.length; i += 1) set.add(clean.slice(i, i + 3));
    return set;
  };
  const ga = grams(a);
  if (ga.size === 0) return 0;
  const gb = grams(b);
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit += 1;
  return hit / ga.size;
}

const LEAK_THRESHOLD = 0.4;

export function parseJsonLoose(text: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(body.slice(start, end + 1)) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}


/** 关键词抽取：中文按 2-4 字滑窗取高频片段太贵，这里只取问句里的实词片段（≥2 字） */
function extractTerms(query: string): string[] {
  const chunks = query.match(/[\u4e00-\u9fff]{2,4}|[A-Za-z0-9%.]{2,}/g) ?? [];
  return [...new Set(chunks)].slice(0, 3);
}

const INTENTS: EvalIntent[] = ['find_fact', 'find_doc', 'find_compare', 'find_prior'];

export async function generateEvalSet(db: DatabaseSync, opts: GenerateOptions): Promise<GenerateResult> {
  const maxItems = Math.max(1, opts.maxItems ?? 60);
  const perFile = Math.max(1, opts.perFile ?? 2);
  // 每题最坏 4 次调用（出题 + 泄漏改写 + 可答性 + 可答性复核）；默认按 4 倍留预算，仍由 maxItems 封顶
  const maxCalls = Math.max(2, opts.maxCalls ?? Math.ceil(maxItems * 4));
  // 总时长按题量自适应：每题约 6s，封顶 15 分钟；网络慢时到点就停、已生成的照常保存
  const deadlineAt =
    Date.now() + Math.max(10_000, opts.deadlineMs ?? Math.min(15 * 60_000, Math.max(60_000, maxItems * 6000)));
  const samples = sampleChunks(db, maxItems, perFile);
  const items: EvalItem[] = [];
  const dropped: GenerateResult['dropped'] = [];
  const seenQueries = new Set<string>();
  let calls = 0;

  const budgetLeft = (need: number): boolean => calls + need <= maxCalls;

  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    if (Date.now() > deadlineAt) {
      dropped.push({ reason: 'budget', detail: '达到总时长上限，停止出题（已生成的题照常保存）' });
      break;
    }
    if (!budgetLeft(2)) {
      dropped.push({ reason: 'budget', detail: `达到模型调用上限 ${maxCalls}` });
      break;
    }
    const intent = INTENTS[i % INTENTS.length];
    const hint = sample.text.slice(0, 200);

    /** 出题（含一次「去泄漏改写」重试） */
    const askQuery = async (extra?: string): Promise<string> => {
      calls += 1;
      const raw = await opts.ask(
        [
          '你在为一个本地知识库造评测题。只输出 JSON，不要解释。',
          `读者场景：投研/写作。意图类型固定为 ${intent}。`,
          `材料标题：${sample.path.split('/').pop() ?? ''}`,
          sample.headingPath ? `章节：${sample.headingPath}` : '',
          `材料开头：${hint}`,
          extra ?? '',
          '要求：写一句用户真的会问的话（≤30 字），不要抄材料原句，不要出现"材料/文档/上文"等元词。',
          '输出：{"query":"...","mustTerms":["用于判定命中的关键词 1-3 个"]}',
        ]
          .filter(Boolean)
          .join('\n'),
      );
      const parsed = parseJsonLoose(raw);
      if (typeof parsed?.['query'] === 'string' && parsed['query'].trim().length > 0) {
        return parsed['query'].trim();
      }
      // 兜底：模型没回 JSON（实测占丢弃大头）→ 取第一行非空、≤60 字的文本当问句
      const line = raw
        .split('\n')
        .map((x) => x.trim())
        .find((x) => x.length >= 4 && x.length <= 60 && !x.startsWith('{') && !x.startsWith('材料') && !x.startsWith('输出'));
      return line ? line.replace(/^["'“”]+|["'“”]+$/g, '').replace(/[。；;]+$/, '') : '';
    };

    let query = await askQuery();
    if (!query) {
      dropped.push({ reason: 'unparsable', detail: '模型没有给出可解析的 query' });
      continue;
    }
    if (seenQueries.has(query)) {
      dropped.push({ reason: 'duplicate', detail: query });
      continue;
    }
    // 去泄漏：抄原文 → 让它改写一次；还超阈值才丢弃（spec §9.2④ 给了 1 次重写预算）
    if (trigramOverlap(query, sample.text) > LEAK_THRESHOLD) {
      if (!budgetLeft(3)) {
        dropped.push({ reason: 'budget', detail: `达到模型调用上限 ${maxCalls}` });
        break;
      }
      const rewritten = await askQuery('上一版太像原文（抄句）。这次必须换一种说法，不许出现原文连续 8 字以上。');
      if (!rewritten) {
        dropped.push({ reason: 'unparsable', detail: '改写后没有可解析的 query' });
        continue;
      }
      query = rewritten;
      if (seenQueries.has(query) || trigramOverlap(query, sample.text) > LEAK_THRESHOLD) {
        dropped.push({ reason: 'leaked', detail: query });
        continue;
      }
    }
    const mustTerms = extractTerms(query);

    // 反向校验：先给 600 字；判不可答时再用 1500 字复核一次（避免"截断导致不可答"被误杀）
    let answerable = await askAnswerable(query, sample.text.slice(0, 600));
    if (!answerable && sample.text.length > 600) {
      answerable = await askAnswerable(query, sample.text.slice(0, 1500));
    }
    if (!answerable) {
      dropped.push({ reason: 'unanswerable', detail: query });
      continue;
    }

    seenQueries.add(query);
    items.push({
      id: `q_${sample.chunkId}`,
      query,
      intent,
      goldPath: sample.path,
      goldChunkId: sample.chunkId,
      mustTerms,
      corpusHash: opts.corpusHash,
    });
  }

  async function askAnswerable(q: string, material: string): Promise<boolean> {
    if (!budgetLeft(1)) return false;
    calls += 1;
    const verdict = await opts.ask(
      ['判断下面这段材料能否回答该问题。只输出 JSON。', `问题：${q}`, `材料：${material}`, '输出：{"answerable":true|false,"reason":"一句话"}'].join('\n'),
    );
    const v = parseJsonLoose(verdict);
    return v?.['answerable'] === true;
  }

  const droppedByReason = dropped.reduce(
    (acc, d) => {
      acc[d.reason] = (acc[d.reason] ?? 0) + 1;
      return acc;
    },
    { unparsable: 0, unanswerable: 0, leaked: 0, duplicate: 0, budget: 0 } as Record<DropReason, number>,
  );

  return { items, dropped, droppedByReason, calls };
}
