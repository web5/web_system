import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { workspaceSubdirSync } from './config';
import { openIndexDb } from './indexer/db';

/**
 * 长期记忆（D-M01 同库不同表 / D-M03 text+SPO / D-M07 先结构化提议）。
 *
 * 权限：AI 只能 **提议**（status=pending），用户确认后才 active、才注入模型。
 * 🔴 secret 永不写库；sensitive 只允许本地/gateway（本版注入先只收 normal）。
 */

export type MemoryKind = 'preference' | 'fact' | 'decision' | 'person' | 'project' | 'other';
export type MemorySensitivity = 'normal' | 'sensitive';
export type MemoryStatus = 'pending' | 'active' | 'archived';
export type MemoryConfidence = 'high' | 'medium' | 'low';

export interface MemoryEntry {
  /** 仅 proposeMemory 返回值用：true 表示命中相似记忆、本次未写入 */
  duplicate?: boolean;
  id: string;
  kind: MemoryKind;
  text: string;
  subject: string;
  predicate: string;
  object: string;
  sensitivity: MemorySensitivity;
  confidence: MemoryConfidence;
  source: string;
  status: MemoryStatus;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryInput {
  kind?: string;
  text: string;
  subject?: string;
  predicate?: string;
  object?: string;
  sensitivity?: string;
  confidence?: string;
  source?: string;
}

const KINDS: MemoryKind[] = ['preference', 'fact', 'decision', 'person', 'project', 'other'];
const CONFIDENCES: MemoryConfidence[] = ['high', 'medium', 'low'];

interface Row {
  id: string;
  kind: string;
  text: string;
  subject: string;
  predicate: string;
  object: string;
  sensitivity: string;
  confidence: string;
  source: string;
  status: string;
  created_at: string;
  updated_at: string;
}

function toEntry(row: Row): MemoryEntry {
  return {
    id: row.id,
    kind: (KINDS.includes(row.kind as MemoryKind) ? row.kind : 'other') as MemoryKind,
    text: row.text,
    subject: row.subject,
    predicate: row.predicate,
    object: row.object,
    sensitivity: row.sensitivity === 'sensitive' ? 'sensitive' : 'normal',
    confidence: (CONFIDENCES.includes(row.confidence as MemoryConfidence) ? row.confidence : 'medium') as MemoryConfidence,
    source: row.source,
    status: (row.status as MemoryStatus) ?? 'pending',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeForCompare(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

function bigrams(text: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < text.length - 1; i += 1) out.add(text.slice(i, i + 2));
  return out;
}

/** 字符二元组 Dice 相似度；包含关系直接 1。用于写入前识别重复记忆。 */
export function memorySimilarity(a: string, b: string): number {
  const x = normalizeForCompare(a);
  const y = normalizeForCompare(b);
  if (x.length === 0 || y.length === 0) return 0;
  if (x === y || x.includes(y) || y.includes(x)) return 1;
  const bx = bigrams(x);
  const by = bigrams(y);
  let common = 0;
  for (const g of bx) if (by.has(g)) common += 1;
  return (2 * common) / (bx.size + by.size);
}

function findSimilar(input: MemoryInput, dbPath?: string): MemoryEntry | null {
  const text = String(input.text ?? '').trim();
  const { active, pending } = listMemories(dbPath);
  for (const m of [...active, ...pending]) {
    const subjectMatch =
      input.subject && m.subject && input.subject.trim() === m.subject.trim() && m.predicate === String(input.predicate ?? '');
    if (subjectMatch) return { ...m, duplicate: true };
    if (memorySimilarity(text, m.text) >= 0.52) return { ...m, duplicate: true };
  }
  return null;
}

export function proposeMemory(input: MemoryInput, dbPath?: string): MemoryEntry {
  const text = String(input.text ?? '').trim();
  if (text.length === 0) throw new Error('记忆内容不能为空');
  if (input.sensitivity === 'secret') throw new Error('secret 级别不写库（D-M06）');
  const similar = findSimilar(input, dbPath);
  if (similar) return similar;
  const now = new Date().toISOString();
  const entry: MemoryEntry = {
    id: `mem_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
    kind: (KINDS.includes(input.kind as MemoryKind) ? input.kind : 'other') as MemoryKind,
    text: text.slice(0, 2000),
    subject: String(input.subject ?? '').slice(0, 200),
    predicate: String(input.predicate ?? '').slice(0, 200),
    object: String(input.object ?? '').slice(0, 500),
    sensitivity: input.sensitivity === 'sensitive' ? 'sensitive' : 'normal',
    confidence: (CONFIDENCES.includes(input.confidence as MemoryConfidence) ? input.confidence : 'medium') as MemoryConfidence,
    source: String(input.source ?? 'chat').slice(0, 100),
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  };
  const db = openIndexDb(dbPath);
  try {
    db.prepare(
      `INSERT INTO memories
       (id, kind, text, subject, predicate, object, sensitivity, confidence, source, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.id,
      entry.kind,
      entry.text,
      entry.subject,
      entry.predicate,
      entry.object,
      entry.sensitivity,
      entry.confidence,
      entry.source,
      entry.status,
      entry.createdAt,
      entry.updatedAt,
    );
  } finally {
    db.close();
  }
  if (dbPath === undefined) syncMemoryLedger();
  return entry;
}

export function listMemories(dbPath?: string): { active: MemoryEntry[]; pending: MemoryEntry[] } {
  const db = openIndexDb(dbPath);
  try {
    const rows = db
      .prepare(`SELECT * FROM memories WHERE status IN ('active','pending') ORDER BY updated_at DESC LIMIT 500`)
      .all() as unknown as Row[];
    const entries = rows.map(toEntry);
    return {
      active: entries.filter((e) => e.status === 'active'),
      pending: entries.filter((e) => e.status === 'pending'),
    };
  } finally {
    db.close();
  }
}

export function confirmMemory(id: string, dbPath?: string): MemoryEntry | null {
  const db = openIndexDb(dbPath);
  let out: MemoryEntry | null = null;
  try {
    const now = new Date().toISOString();
    db.prepare(`UPDATE memories SET status = 'active', updated_at = ? WHERE id = ? AND status = 'pending'`).run(now, id);
    const row = db.prepare(`SELECT * FROM memories WHERE id = ?`).get(id) as unknown as Row | undefined;
    out = row ? toEntry(row) : null;
  } finally {
    db.close();
  }
  if (dbPath === undefined) syncMemoryLedger();
  return out;
}

export function rejectMemory(id: string, dbPath?: string): boolean {
  const db = openIndexDb(dbPath);
  let changed = false;
  try {
    const now = new Date().toISOString();
    const res = db.prepare(`UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ? AND status = 'pending'`).run(now, id);
    changed = Number(res.changes) > 0;
  } finally {
    db.close();
  }
  if (dbPath === undefined) syncMemoryLedger();
  return changed;
}

export function forgetMemory(id: string, dbPath?: string): boolean {
  const db = openIndexDb(dbPath);
  let changed = false;
  try {
    const res = db.prepare(`DELETE FROM memories WHERE id = ?`).run(id);
    changed = Number(res.changes) > 0;
  } finally {
    db.close();
  }
  if (dbPath === undefined) syncMemoryLedger();
  return changed;
}

/** 注入用：只取 active + normal（sensitive 不进出外网模型的上下文） */
export function activeMemoriesForInjection(limit = 20, dbPath?: string): MemoryEntry[] {
  const db = openIndexDb(dbPath);
  try {
    const rows = db
      .prepare(
        `SELECT * FROM memories WHERE status = 'active' AND sensitivity = 'normal' ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(Math.max(1, Math.min(100, limit))) as unknown as Row[];
    return rows.map(toEntry);
  } finally {
    db.close();
  }
}

export function memoryLedgerPath(): string | null {
  return workspaceSubdirSync('memory');
}

function cell(v: string): string {
  return String(v ?? '').replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim();
}

/**
 * 以数据库为准重写 00-中枢/记忆.md（A1：DB 是真源，文件是投影）。
 * 测试/冒烟不写用户文件。
 */
export function syncMemoryLedger(): void {
  if (process.env['VITEST'] || process.env['SCENARIO_SMOKE'] === '1') return;
  const target = memoryLedgerPath();
  if (!target) return;
  const { active, pending } = listMemories();
  const rows = [
    ...pending.map((m) => ({ ...m, state: '待确认' })),
    ...active.map((m) => ({ ...m, state: '已记住' })),
  ];
  const lines = [
    '# 长期记忆',
    '',
    '> 本文件由「方寸记忆」面板自动生成（DB 是真源）；要改请用顶栏「记忆」。',
    '',
    '| 编号 | 类型 | 内容 | 敏感级 | 置信度 | 状态 | 日期 |',
    '|---|---|---|---|---|---|---|',
    ...rows.map((m, i) => {
      const date = (m.createdAt ?? '').slice(0, 10);
      return `| M${i + 1} | ${cell(m.kind)} | ${cell(m.text)} | ${cell(m.sensitivity)} | ${cell(m.confidence)} | ${m.state} | ${date} |`;
    }),
    '',
  ];
  try {
    mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}`;
    writeFileSync(tmp, lines.join('\n'), 'utf-8');
    renameSync(tmp, target);
  } catch {
    // 同步失败不影响记忆写入本身
  }
}
