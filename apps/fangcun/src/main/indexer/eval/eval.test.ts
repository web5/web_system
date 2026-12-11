import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { tokensForIndex } from '@fangcun/core';
import { insertChunks, openIndexDb, upsertFile, upsertWorkspace } from '../db';
import { countEventsSince, recordIndexEvent } from '../events';
import { corpusHashOf, extractQuery, generateEvalSet, sampleChunks, trigramOverlap, type EvalItem } from './generate';
import { resolveEvalModel } from './model';
import { buildEvalRun, scoreEvalSet } from './score';
import { loadEvalSet, parseEvalSet, saveEvalSet, shouldRegenerate } from './store';

/**
 * 自建评测 + 埋点（spec fangcun-index-evaluation FR-1~FR-7）。
 * 模型调用全部用桩，测试不碰网络、不花 token。
 */

const LONG_TEXT = '净息差 1.83%，同比下降 12bp；手续费收入 12.4 亿元，同比增长 8%。这是年报财务摘要的核心数据。';

function seedDb(): { db: DatabaseSync; ids: number[] } {
  const db = openIndexDb(':memory:');
  const ws = upsertWorkspace(db, '/space');
  const ids: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const fileId = upsertFile(db, {
      workspaceId: ws,
      path: `/space/30-创作与产物/年报-${i}.md`,
      size: 100,
      mtime: Date.now(),
      ext: 'md',
      sha256: `${i}`.repeat(64).slice(0, 64),
      textStatus: 'indexed',
      indexedAt: new Date().toISOString(),
    });
    insertChunks(db, fileId, [
      {
        kind: 'text',
        ordinal: 0,
        headingPath: '财务摘要',
        lineStart: 1,
        lineEnd: 3,
        charStart: 0,
        charEnd: LONG_TEXT.length,
        text: LONG_TEXT,
        tokens: tokensForIndex(LONG_TEXT),
      },
    ]);
    const row = db.prepare('SELECT id FROM chunks WHERE file_id = ?').get(fileId) as { id: number };
    ids.push(Number(row.id));
  }
  return { db, ids };
}

describe('埋点', () => {
  it('写入与按类型统计；写失败不抛错', () => {
    const db = openIndexDb(':memory:');
    expect(recordIndexEvent(db, { type: 'search', payload: { intent: 'find_fact' } })).toBe(true);
    expect(recordIndexEvent(db, { type: 'prefetch', payload: { n: 2 } })).toBe(true);
    const counts = countEventsSince(db, new Date(Date.now() - 60_000).toISOString());
    expect(counts.find((c) => c.type === 'search')?.n).toBe(1);
    // 表不存在时返回空数组而不是抛错
    const broken = openIndexDb(':memory:');
    broken.exec('DROP TABLE index_events');
    expect(countEventsSince(broken, '2020-01-01')).toEqual([]);
    expect(recordIndexEvent(broken, { type: 'search' })).toBe(false);
    db.close();
    broken.close();
  });
});

describe('query 解析兜底', () => {
  it('JSON 直接取 query；围栏 JSON 也能取', () => {
    expect(extractQuery('{"query":"净息差怎么样","mustTerms":["净息差"]}')).toBe('净息差怎么样');
    expect(extractQuery('{"question":"这家银行不良率多少"}')).toBe('这家银行不良率多少');
    expect(extractQuery('{"q":"拨备覆盖率是多少"}')).toBe('拨备覆盖率是多少');
    expect(extractQuery('```json\n{"query":"手续费收入多少"}\n```')).toBe('手续费收入多少');
  });

  it('非 JSON：跳过说明行，取第一句像问句的文本', () => {
    const raw = '好的，下面是题目：\n净息差和手续费收入分别怎么样？\n（去掉标点）';
    expect(extractQuery(raw)).toContain('净息差');
    expect(extractQuery(raw)).not.toContain('好的');
  });

  it('纯说明/示例行不会误当问句', () => {
    expect(extractQuery('输出格式：{"query":"一家银行的净息差"}')).toBe('一家银行的净息差');
    expect(extractQuery('示例：一家银行的净息差是多少')).toBe('一家银行的净息差是多少');
    expect(extractQuery('{')).toBe('');
  });
});

describe('自建评测集', () => {
  it('抽样确定性：同库两次抽样结果一致，且每文件不超上限', () => {
    const { db } = seedDb();
    const a = sampleChunks(db, 10, 1);
    const b = sampleChunks(db, 10, 1);
    expect(a.map((x) => x.chunkId)).toEqual(b.map((x) => x.chunkId));
    expect(a).toHaveLength(3);
    expect(sampleChunks(db, 10, 2)).toHaveLength(3);
    db.close();
  });

  it('3-gram 重叠：抄原文会被判泄漏', () => {
    expect(trigramOverlap(LONG_TEXT, LONG_TEXT)).toBeGreaterThan(0.9);
    expect(trigramOverlap('净息差多少', LONG_TEXT)).toBeLessThan(0.4);
  });

  it('出题 → 反向校验 → 去泄漏：正常题入库，抄原文/不可答/重复的丢弃', async () => {
    const { db } = seedDb();
    let n = 0;
    const ask = async (prompt: string): Promise<string> => {
      n += 1;
      if (prompt.includes('能否回答')) return '{"answerable":true}';
      // 第一版抄原文 → 触发「改写」；改写版换成正常问句（这条链路要能救回来，而不是直接丢）
      if (n === 1) return `{"query":"${LONG_TEXT.slice(0, 12)}","mustTerms":["净息差"]}`;
      if (prompt.includes('上一版太像原文')) return '{"query":"这家公司净息差和手续费收入怎么样","mustTerms":["净息差"]}';
      if (prompt.includes('年报-1')) return '{"query":"第二家公司的净息差是多少","mustTerms":["净息差"]}';
      return '{"query":"年报里的净息差和手续费收入怎么样","mustTerms":["净息差","手续费"]}';
    };
    const res = await generateEvalSet(db, { ask, corpusHash: corpusHashOf(db), maxItems: 3, perFile: 1 });
    expect(res.calls).toBeGreaterThan(0);
    expect(res.items.length).toBeGreaterThanOrEqual(1);
    // 改写救回来了 → 不该记 leaked
    expect(res.dropped.some((d) => d.reason === 'leaked')).toBe(false);
    for (const item of res.items) {
      expect(item.goldPath).toContain('/space/');
      expect(item.corpusHash).toBe(corpusHashOf(db));
      expect(item.intent).toMatch(/find_/);
    }
    db.close();
  });

  it('改写后仍抄原文 → 丢弃并计入 droppedByReason.leaked', async () => {
    const { db } = seedDb();
    const ask = async (prompt: string): Promise<string> => {
      if (prompt.includes('能否回答')) return '{"answerable":true}';
      return `{"query":"${LONG_TEXT.slice(0, 12)}","mustTerms":["净息差"]}`;
    };
    const res = await generateEvalSet(db, { ask, corpusHash: 'x', maxItems: 1, perFile: 1, maxCalls: 6 });
    expect(res.items).toHaveLength(0);
    expect(res.droppedByReason.leaked).toBeGreaterThanOrEqual(1);
    expect(Object.values(res.droppedByReason).reduce((a, b) => a + b, 0)).toBe(res.dropped.length);
    db.close();
  });

  it('成本闸门：模型调用次数有上限', async () => {
    const { db } = seedDb();
    const ask = async (prompt: string): Promise<string> =>
      prompt.includes('能否回答') ? '{"answerable":true}' : '{"query":"净息差怎么样","mustTerms":["净息差"]}';
    const res = await generateEvalSet(db, { ask, corpusHash: 'x', maxItems: 10, maxCalls: 2 });
    expect(res.calls).toBeLessThanOrEqual(2);
    db.close();
  });
});

describe('判分', () => {
  it('gold 命中 → recall/MRR 满分；gold 不在结果里 → 记 failure', () => {
    const { db, ids } = seedDb();
    const goldPath = '/space/30-创作与产物/年报-0.md';
    const items: EvalItem[] = [
      { id: 'q1', query: '净息差', intent: 'find_fact', goldPath, goldChunkId: ids[0], mustTerms: [], corpusHash: 'x' },
      {
        id: 'q2',
        query: '净息差',
        intent: 'find_fact',
        goldPath: '/space/不存在.md',
        goldChunkId: 999,
        mustTerms: [],
        corpusHash: 'x',
      },
    ];
    const metrics = scoreEvalSet(db, items);
    expect(metrics.samples).toBe(2);
    expect(metrics.recall5).toBeCloseTo(0.5, 5);
    expect(metrics.mrr).toBeCloseTo(0.5, 5);
    expect(metrics.contextPrecision).toBeGreaterThan(0);
    expect(metrics.failures).toHaveLength(1);
    expect(metrics.failures[0].id).toBe('q2');
    db.close();
  });

  it('空题集不报假分；样本 <40 标「样本不足」', () => {
    const { db } = seedDb();
    const empty = scoreEvalSet(db, []);
    expect(empty.samples).toBe(0);
    const run = buildEvalRun({ corpusHash: 'x', metrics: empty, dropped: 3 });
    expect(run.smallSample).toBe(true);
    expect(run.dropped).toBe(3);
    db.close();
  });
});

describe('评测集落盘', () => {
  it('原子写 + 容错读；语料变了才要求重建', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'fangcun-eval-'));
    const file = path.join(dir, 'set.jsonl');
    const items: EvalItem[] = [
      { id: 'q1', query: '净息差', intent: 'find_fact', goldPath: '/a.md', goldChunkId: 1, mustTerms: ['净息差'], corpusHash: 'h1' },
    ];
    saveEvalSet(items, file);
    expect(readFileSync(file, 'utf-8')).toContain('净息差');
    expect(loadEvalSet(file)).toHaveLength(1);
    expect(shouldRegenerate(loadEvalSet(file), 'h1')).toBe(false);
    expect(shouldRegenerate(loadEvalSet(file), 'h2')).toBe(true);
    // 坏行跳过
    expect(parseEvalSet('not-json\n{"query":"ok","goldPath":"/a.md","goldChunkId":2}')).toHaveLength(1);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('评测模型选择', () => {
  it('配了 evalModel 就用它，否则回落主模型', () => {
    expect(resolveEvalModel({ model: 'pro', evalModel: 'flash' })).toBe('flash');
    expect(resolveEvalModel({ model: 'pro' })).toBe('pro');
    expect(resolveEvalModel({ model: 'pro', evalModel: '  ' })).toBe('pro');
    expect(resolveEvalModel({})).toBeUndefined();
  });
});
