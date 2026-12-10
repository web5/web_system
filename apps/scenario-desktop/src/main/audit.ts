import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { auditPath } from './config';
import type { AuditEntry } from '../shared/types';

/**
 * 审计流水：只 append，从不 rewrite（渲染进程被注入也改不了历史）。
 * seq 在进程内单调递增，启动时按已有行数续号 —— 跨进程唯一，但**不是**哈希链（D4 在 M1 补）。
 */
let seq = 0;
let initialized = false;

async function ensureSeq(): Promise<void> {
  if (initialized) return;
  initialized = true;
  try {
    const text = await readFile(auditPath(), 'utf-8');
    seq = text.split('\n').filter((line) => line.trim().length > 0).length;
  } catch {
    seq = 0;
  }
}

export async function appendAudit(
  input: Omit<AuditEntry, 'seq' | 'ts'> & { ts?: string },
): Promise<AuditEntry> {
  await ensureSeq();
  const entry: AuditEntry = {
    actor: input.actor,
    action: input.action,
    detail: input.detail,
    seq: seq++,
    ts: input.ts ?? new Date().toISOString(),
  };
  const file = auditPath();
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf-8');
  return entry;
}
