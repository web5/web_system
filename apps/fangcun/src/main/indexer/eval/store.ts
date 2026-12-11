import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { appDir } from '../../config';
import type { EvalItem } from './generate';
import type { EvalRun } from './score';
import type { AblationResult } from './ablation';

/**
 * 评测集与结果落盘（spec fangcun-index-evaluation FR-5）。
 *
 * 为什么用 JSONL 而不是入库：体积小、可 diff、可手工看一眼、不随索引库迁移丢。
 * 位置：`<appDir>/index/eval-set.jsonl` 与 `eval-runs.jsonl`。
 */

export function evalDir(): string {
  return path.join(appDir(), 'index');
}

export function evalSetPath(): string {
  return path.join(evalDir(), 'eval-set.jsonl');
}

export function evalRunsPath(): string {
  return path.join(evalDir(), 'eval-runs.jsonl');
}

export function evalLiftPath(): string {
  return path.join(evalDir(), 'eval-lift.jsonl');
}

/** 容错解析：坏行跳过，不因为一行烂 JSON 让整份评测集不可用 */
export function parseEvalSet(text: string): EvalItem[] {
  const out: EvalItem[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const raw = JSON.parse(trimmed) as unknown;
      if (typeof raw !== 'object' || raw === null) continue;
      const o = raw as Record<string, unknown>;
      const query = typeof o['query'] === 'string' ? o['query'].trim() : '';
      const goldPath = typeof o['goldPath'] === 'string' ? o['goldPath'] : '';
      const goldChunkId = Number(o['goldChunkId']);
      if (!query || !goldPath || !Number.isFinite(goldChunkId)) continue;
      const intent = String(o['intent'] ?? 'find_fact');
      out.push({
        id: typeof o['id'] === 'string' ? o['id'] : `q_${goldChunkId}`,
        query,
        intent:
          intent === 'find_doc' || intent === 'find_compare' || intent === 'find_prior' ? intent : 'find_fact',
        goldPath,
        goldChunkId,
        mustTerms: Array.isArray(o['mustTerms']) ? (o['mustTerms'] as unknown[]).map((t) => String(t)) : [],
        corpusHash: typeof o['corpusHash'] === 'string' ? o['corpusHash'] : '',
      });
    } catch {
      continue;
    }
  }
  return out;
}

export function loadEvalSet(file = evalSetPath()): EvalItem[] {
  if (!existsSync(file)) return [];
  try {
    return parseEvalSet(readFileSync(file, 'utf-8'));
  } catch {
    return [];
  }
}

/** 原子写（tmp + rename），避免评测跑到一半被读到半份题 */
export function saveEvalSet(items: EvalItem[], file = evalSetPath()): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const body = items.map((i) => JSON.stringify(i)).join('\n');
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${body}\n`, 'utf-8');
  renameSync(tmp, file);
}

export function appendEvalRun(run: EvalRun, file = evalRunsPath()): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(run)}\n`, 'utf-8');
  } catch {
    // 结果落盘失败不影响本次判分返回
  }
}

export function loadLastEvalRun(file = evalRunsPath()): EvalRun | null {
  if (!existsSync(file)) return null;
  try {
    const lines = readFileSync(file, 'utf-8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const last = lines[lines.length - 1];
    if (!last) return null;
    return JSON.parse(last) as EvalRun;
  } catch {
    return null;
  }
}

/** 语料变了才重出题（hash 不一致即重建；同 hash 只重跑判分，零模型成本） */
export function shouldRegenerate(items: EvalItem[], corpusHash: string): boolean {
  if (items.length === 0) return true;
  return items.some((i) => i.corpusHash !== corpusHash);
}

/** Index Lift 结果追加（体积小，永久保留；不覆盖历史才能看"改了什么之后变好/变差"） */
export function appendLift(result: AblationResult, file = evalLiftPath()): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(result)}\n`, 'utf-8');
  } catch {
    // 落盘失败不影响返回
  }
}

export function loadLastLift(file = evalLiftPath()): AblationResult | null {
  if (!existsSync(file)) return null;
  try {
    const lines = readFileSync(file, 'utf-8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const last = lines[lines.length - 1];
    return last ? (JSON.parse(last) as AblationResult) : null;
  } catch {
    return null;
  }
}
