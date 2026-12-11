import { stat } from 'node:fs/promises';
import { nowIso, type ToolContext, type ToolResult, type ToolSpec } from '@fangcun/core';
import { indexPath, loadConfig } from '../config';
import { indexStats, openIndexDb } from '../indexer/db';
import { buildSpatialMap } from '../indexer/map';
import { recordIndexEvent } from '../indexer/events';
import { getChunkContext } from '../indexer/chunkContext';
import { buildEvalSetOnce, scoreOnce } from '../indexer/eval/run';
import { liftSummary, runAblation } from '../indexer/eval/ablation';
import { appendLift, loadEvalSet } from '../indexer/eval/store';
import { createEvalAsk } from '../indexer/eval/model';
import type { SearchIntent } from '../indexer/search';
import { indexSingleFile, scanAndIndex } from '../indexer/scan';
import { searchIndex } from '../indexer/search';
import { isInsideRoots, isSensitivePath, normalizePath } from '../safety/paths';

/**
 * 本地索引三件套：kb.index（建/更新索引）、kb.search（检索）、kb.stats（索引状态）。
 * 三个都是「只读用户磁盘」的语义：index 只读文件、写的是应用私有库；search/stats 纯读库。
 */

function asRecord(input: unknown): Record<string, unknown> {
  return typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
}

async function runKbIndex(input: unknown, ctx: ToolContext): Promise<ToolResult> {
  const asOf = nowIso();
  const raw = asRecord(input);
  const cfg = loadConfig();
  const declared = typeof raw['path'] === 'string' && raw['path'].trim().length > 0 ? raw['path'].trim() : cfg.indexRoots[0];
  if (!declared) {
    return {
      ok: false,
      as_of: asOf,
      error:
        '没有声明要索引的目录：在 ~/.fangcun/config.json 里加 indexRoots（字符串数组），或调用时传 path。V1 不自动猜目录（05 §5.1 的「只答是/否」在 M1）。',
    };
  }

  const root = normalizePath(declared);
  if (isSensitivePath(root)) {
    return { ok: false, as_of: asOf, error: `拒绝索引：路径命中敏感清单（凭证/私钥）→ ${root}` };
  }
  const roots = ctx.allowedRoots && ctx.allowedRoots.length > 0 ? ctx.allowedRoots : cfg.allowedRoots;
  if (!isInsideRoots(root, roots)) {
    return { ok: false, as_of: asOf, error: `拒绝索引：路径不在允许范围内 → ${root}` };
  }
  try {
    const st = await stat(root);
    if (st.isFile()) {
      const db = openIndexDb();
      try {
        const one = await indexSingleFile(db, root);
        return {
          ok: true,
          as_of: asOf,
          data: {
            summary: one.reused
              ? '文件内容未变化，索引已是最新'
              : `已索引 1 个文件（${one.chunks} 块）`,
            mode: 'file',
            root,
            indexed: one.reused ? 0 : 1,
            chunks: one.chunks,
            reused: one.reused,
            stats: indexStats(db),
          },
        };
      } finally {
        db.close();
      }
    }
    if (!st.isDirectory()) {
      return { ok: false, as_of: asOf, error: `既不是文件也不是目录：${root}` };
    }
  } catch {
    return { ok: false, as_of: asOf, error: `目录不存在：${root}` };
  }

  const maxFiles = typeof raw['maxFiles'] === 'number' && raw['maxFiles'] > 0 ? Math.floor(raw['maxFiles']) : 20000;
  const db = openIndexDb();
  try {
    const result = await scanAndIndex({ db, root, maxFiles });
    return {
      ok: true,
      as_of: result.asOf,
      data: {
        summary: `扫描 ${result.scanned}，入库 ${result.indexed}，跳过 ${result.skipped}，不支持 ${result.unsupported}`,
        ...result,
        stats: indexStats(db),
        dbPath: indexPath(),
      },
    };
  } finally {
    db.close();
  }
}

async function runKbSearch(input: unknown): Promise<ToolResult> {
  const raw = asRecord(input);
  const query = typeof raw['query'] === 'string' ? raw['query'].trim() : '';
  if (query.length === 0) return { ok: false, as_of: nowIso(), error: 'query 必须是非空字符串' };
  const limit = typeof raw['limit'] === 'number' && raw['limit'] > 0 ? Math.floor(raw['limit']) : 10;
  // 🔴 必须展开 ~ 并归一化：searchIndex 内部用 path.resolve，传 ~/Downloads 会被解析成 <cwd>/~/Downloads
  const root =
    typeof raw['root'] === 'string' && raw['root'].trim().length > 0
      ? normalizePath(raw['root'].trim())
      : undefined;

  const intentRaw = typeof raw['intent'] === 'string' ? raw['intent'] : '';
  const intent: SearchIntent =
    intentRaw === 'find_doc' || intentRaw === 'find_compare' || intentRaw === 'find_prior' ? intentRaw : 'find_fact';
  const types = Array.isArray(raw['types'])
    ? (raw['types'] as unknown[]).filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : undefined;
  const since = typeof raw['since'] === 'string' && raw['since'].trim().length > 0 ? raw['since'].trim() : undefined;
  const until = typeof raw['until'] === 'string' && raw['until'].trim().length > 0 ? raw['until'].trim() : undefined;

  const res = searchIndex({
    query,
    limit,
    intent,
    ...(root ? { root } : {}),
    ...(types ? { types } : {}),
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
  });
  // 埋点：判分/聪明度要用「检索了多少次、裁决如何、耗时多少」
  try {
    const evDb = openIndexDb();
    try {
      recordIndexEvent(evDb, {
        type: 'search',
        payload: { intent, hits: res.hits.length, verdict: res.verdict, coverage: res.coverage, tookMs: res.tookMs },
      });
    } finally {
      evDb.close();
    }
  } catch {
    // 埋点失败不影响检索
  }
  return { ok: true, as_of: res.asOf, data: { summary: `${res.verdict} · ${res.hits.length} 条命中`, ...res } };
}

async function runKbStats(): Promise<ToolResult> {
  const asOf = nowIso();
  const db = openIndexDb();
  try {
    return { ok: true, as_of: asOf, data: { ...indexStats(db), dbPath: indexPath() } };
  } finally {
    db.close();
  }
}

export const kbIndexTool: ToolSpec = {
  name: 'kb.index',
  title: '建/更新本地索引',
  description:
    '扫描一个本地目录（只读文件、只写应用私有索引库），把文本文件切块进 FTS5 索引。path 必须是目录；单文件请用 file.read。敏感目录与依赖/缓存目录自动排除；docx/pdf/xlsx 本版只记元数据。重复调用只处理内容变化的文件。',
  risk: 'medium',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '要索引的目录（绝对路径或 ~/）。省略则用 config.json 的 indexRoots[0]' },
      maxFiles: { type: 'number', description: '本次最多索引多少个文件（默认 20000）' },
    },
    required: [],
  },
  run: runKbIndex,
};

export const kbSearchTool: ToolSpec = {
  name: 'kb.search',
  title: '检索本地索引',
  description:
    '在已建索引的本地目录里做 BM25 全文检索（中文按二元组切词）。root 可写 ~/Downloads 或绝对路径（会展开）。每条结果带片段、引用坐标（路径#行号区间）和「为什么命中」。',
  risk: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '检索词/问题片段，中文可用 2 字词' },
      intent: {
        type: 'string',
        enum: ['find_doc', 'find_fact', 'find_compare', 'find_prior'],
        description: '意图：找材料 / 找事实 / 跨文档对比 / 找历史结论（find_doc 会优先文件名）',
      },
      types: { type: 'array', items: { type: 'string' }, description: '只看这些类型（md/pdf/docx/xlsx…）' },
      since: { type: 'string', description: '修改时间下界（2026-12-01 或 ISO）' },
      until: { type: 'string', description: '修改时间上界' },
      limit: { type: 'number', description: '返回条数（默认 10，上限 50）' },
      root: { type: 'string', description: '只在某个目录下搜（可选）' },
    },
    required: ['query'],
  },
  run: runKbSearch,
};

async function runKbMap(): Promise<ToolResult> {
  const asOf = nowIso();
  const db = openIndexDb();
  try {
    const map = buildSpatialMap(db);
    return { ok: true, as_of: asOf, data: { summary: map.text, ...map.json } };
  } finally {
    db.close();
  }
}

async function runKbChunk(input: unknown): Promise<ToolResult> {
  const asOf = nowIso();
  const raw = asRecord(input);
  const id = typeof raw['chunkId'] === 'number' ? Math.floor(raw['chunkId']) : Number(raw['chunkId']);
  if (!Number.isFinite(id) || id <= 0) return { ok: false, as_of: asOf, error: 'chunkId 必须是正整数' };
  const db = openIndexDb();
  try {
    const ctx = getChunkContext(db, id);
    if (!ctx) return { ok: false, as_of: asOf, error: `没有这个块：${id}（可能已被重索引）` };
    return { ok: true, as_of: asOf, data: { summary: `${ctx.locator}`, ...ctx } };
  } finally {
    db.close();
  }
}

async function runKbEval(): Promise<ToolResult> {
  const asOf = nowIso();
  const db = openIndexDb();
  try {
    const res = scoreOnce(db);
    if (!res) {
      return {
        ok: false,
        as_of: asOf,
        error: '还没有评测集：需要先「出题」（kb.eval.build，会花 token，需用户批准）。判分本身不花 token。',
      };
    }
    const r = res.run;
    return {
      ok: true,
      as_of: asOf,
      data: {
        summary: `recall@5 ${(r.recall5 * 100).toFixed(0)}% · MRR ${r.mrr.toFixed(2)} · 精确率 ${(
          r.contextPrecision * 100
        ).toFixed(0)}% · 样本 ${r.samples}${r.smallSample ? '（样本不足）' : ''}`,
        ...r,
      },
    };
  } finally {
    db.close();
  }
}

export const kbEvalTool: ToolSpec = {
  name: 'kb.eval',
  title: '索引评测（判分）',
  description:
    '按现成评测集给本地索引判分（recall@5 / MRR / 上下文精确率），零模型成本。没有评测集时提示先出题。',
  risk: 'low',
  inputSchema: { type: 'object', properties: {}, required: [] },
  run: runKbEval,
};

async function runKbEvalBuild(input: unknown): Promise<ToolResult> {
  const asOf = nowIso();
  const raw = asRecord(input);
  const force = raw['force'] === true;
  const maxItems = typeof raw['maxItems'] === 'number' && raw['maxItems'] > 0 ? Math.min(Math.floor(raw['maxItems']), 200) : undefined;
  const deadlineMs =
    typeof raw['deadlineMs'] === 'number' && raw['deadlineMs'] >= 10_000 ? Math.floor(raw['deadlineMs']) : undefined;
  const db = openIndexDb();
  try {
    const res = await buildEvalSetOnce(db, createEvalAsk(), {
      force,
      ...(maxItems ? { maxItems } : {}),
      ...(deadlineMs ? { deadlineMs } : {}),
    });
    return {
      ok: true,
      as_of: asOf,
      data: {
        summary: res.saved
          ? `已生成 ${res.items.length} 道题（丢弃 ${res.dropped.length}：${Object.entries(res.droppedByReason)
              .filter(([, n]) => n > 0)
              .map(([k, n]) => `${k}=${n}`)
              .join(' ') || '无'}；模型调用 ${res.calls} 次）`
          : res.reason ?? '未生成',
        ...res,
      },
    };
  } catch (err) {
    return { ok: false, as_of: asOf, error: `出题失败：${(err as Error).message}` };
  } finally {
    db.close();
  }
}

async function runKbEvalLift(input: unknown): Promise<ToolResult> {
  const asOf = nowIso();
  const raw = asRecord(input);
  const maxItems = typeof raw['maxItems'] === 'number' && raw['maxItems'] > 0 ? Math.min(Math.floor(raw['maxItems']), 30) : 10;
  const items = loadEvalSet();
  if (items.length === 0) {
    return { ok: false, as_of: asOf, error: '还没有评测集：先出题（kb.eval.build）再算 Index Lift' };
  }
  const db = openIndexDb();
  try {
    const result = await runAblation(db, items, { ask: createEvalAsk(), maxItems });
    appendLift(result);
    return { ok: true, as_of: asOf, data: { summary: liftSummary(result), ...result } };
  } catch (err) {
    return { ok: false, as_of: asOf, error: `Index Lift 失败：${(err as Error).message}` };
  } finally {
    db.close();
  }
}

export const kbEvalLiftTool: ToolSpec = {
  name: 'kb.eval.lift',
  title: '索引贡献（Index Lift）',
  description:
    '离线反事实：同一批题各跑 A（带检索）/B（不带检索），配对 judge 判优劣，算 Index Lift。会花 token（每题 3 次调用），需用户批准。',
  risk: 'medium',
  inputSchema: {
    type: 'object',
    properties: { maxItems: { type: 'number', description: '最多测几道题（默认 10，上限 30）' } },
    required: [],
  },
  run: runKbEvalLift,
};

export const kbEvalBuildTool: ToolSpec = {
  name: 'kb.eval.build',
  title: '索引评测（出题）',
  description:
    '从语料自动生成评测题（抽样→出题→反向校验→去泄漏），会调用模型并花 token；语料没变则直接跳过。需要用户批准。',
  risk: 'medium',
  inputSchema: {
    type: 'object',
    properties: {
      force: { type: 'boolean', description: '语料没变也重建' },
      maxItems: { type: 'number', description: '最多生成几道题（默认 60）' },
      deadlineMs: { type: 'number', description: '总时长上限（毫秒，默认按题量自适应，封顶 15 分钟）' },
    },
    required: [],
  },
  run: runKbEvalBuild,
};

export const kbChunkTool: ToolSpec = {
  name: 'kb.chunk',
  title: '取单块原文',
  description:
    '按 chunkId 取一块正文（≤1500 字）+ 相邻块指针。kb.search 命中后想看全文时用它，不要用 file.read 读整篇（30 页研报整读 ≈ 2 万字，只有一段有用）。',
  risk: 'low',
  inputSchema: {
    type: 'object',
    properties: { chunkId: { type: 'number', description: 'kb.search 结果里的 chunkId' } },
    required: ['chunkId'],
  },
  run: runKbChunk,
};

export const kbMapTool: ToolSpec = {
  name: 'kb.map',
  title: '空间地图',
  description:
    '返回用户空间的地图：顶层目录与文件数、最近改动的文件、索引状态。系统每轮也会自动注入摘要；这个工具用于用户明确问「我空间里有什么/最近改了什么」。',
  risk: 'low',
  inputSchema: { type: 'object', properties: {}, required: [] },
  run: runKbMap,
};

export const kbStatsTool: ToolSpec = {
  name: 'kb.stats',
  title: '索引状态',
  description: '返回本地索引库的文件数/块数/最近一次扫描作业状态。',
  risk: 'low',
  inputSchema: { type: 'object', properties: {}, required: [] },
  run: runKbStats,
};
