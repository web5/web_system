import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appDir } from './config';

/**
 * 会话持久化（主进程）—— `~/.fangcun/conversations/<id>.json`。
 *
 * 只存「消息与时间」，不存 token/请求头；文件权限 600。
 * 单会话最多 400 条（从最旧裁）；会话目录最多 200 个（最旧的删）。
 */

/** 回合里出现过的卡片（工具结果 / 改稿提议），用于重启后还原历史 */
export type StoredCard =
  | {
      kind: 'tool';
      name: string;
      ok: boolean;
      input?: string;
      output?: string;
      as_of: string;
    }
  | {
      kind: 'proposal';
      edits: Array<{ find: string; replace: string }>;
      reason?: string;
      docPath?: string;
    };

export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  cards?: StoredCard[];
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  bundleId?: string;
  messages: StoredMessage[];
}

const MAX_MESSAGES = 400;
const MAX_CONVERSATIONS = 200;

export function conversationsDir(): string {
  // 冒烟用独立目录：不把测试对话写进用户真实会话（否则下次启动会恢复出「只回复两个字：收到」）
  if (process.env['SCENARIO_SMOKE'] === '1') {
    return path.join(os.tmpdir(), `fangcun-smoke-conversations-${process.pid}`);
  }
  return path.join(appDir(), 'conversations');
}

function conversationPath(id: string): string {
  if (!/^conv_[a-z0-9_]+$/.test(id)) throw new Error(`非法会话 id：${id}`);
  return path.join(conversationsDir(), `${id}.json`);
}

function newId(): string {
  return `conv_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
}

async function writeAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
  await rename(tmp, file);
}

function normalizeCard(raw: unknown): StoredCard | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const c = raw as Record<string, unknown>;
  if (c['kind'] === 'proposal') {
    const edits = Array.isArray(c['edits'])
      ? (c['edits'] as unknown[])
          .filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null)
          .map((e) => ({ find: String(e['find'] ?? ''), replace: String(e['replace'] ?? '') }))
          .filter((e) => e.find.length > 0)
      : typeof c['find'] === 'string' && typeof c['replace'] === 'string'
        ? [{ find: c['find'], replace: c['replace'] }]
        : [];
    if (edits.length === 0) return null;
    return {
      kind: 'proposal',
      edits,
      ...(typeof c['reason'] === 'string' ? { reason: c['reason'] } : {}),
      ...(typeof c['docPath'] === 'string' ? { docPath: c['docPath'] } : {}),
    };
  }
  if (c['kind'] === 'tool') {
    return {
      kind: 'tool',
      name: String(c['name'] ?? 'tool'),
      ok: c['ok'] === true,
      ...(typeof c['input'] === 'string' ? { input: c['input'] } : {}),
      ...(typeof c['output'] === 'string' ? { output: c['output'] } : {}),
      as_of: String(c['as_of'] ?? new Date().toISOString()),
    };
  }
  return null;
}

function normalize(raw: unknown, id: string): Conversation | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const d = raw as Record<string, unknown>;
  if (typeof d['id'] !== 'string' || d['id'] !== id) return null;
  const messages = Array.isArray(d['messages'])
    ? (d['messages'] as unknown[])
        .filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null)
        .map((m) => {
          const cards = Array.isArray(m['cards'])
            ? (m['cards'] as unknown[]).map(normalizeCard).filter((c): c is StoredCard => c !== null)
            : [];
          return {
            id: typeof m['id'] === 'string' ? m['id'] : `m_${randomBytes(3).toString('hex')}`,
            role: m['role'] === 'assistant' ? ('assistant' as const) : ('user' as const),
            content: typeof m['content'] === 'string' ? m['content'] : '',
            createdAt: typeof m['createdAt'] === 'string' ? m['createdAt'] : new Date().toISOString(),
            ...(cards.length > 0 ? { cards } : {}),
          };
        })
        .filter((m) => m.content.length > 0 || (m.cards?.length ?? 0) > 0)
    : [];
  return {
    id,
    title: typeof d['title'] === 'string' ? d['title'] : '',
    createdAt: typeof d['createdAt'] === 'string' ? d['createdAt'] : new Date().toISOString(),
    updatedAt: typeof d['updatedAt'] === 'string' ? d['updatedAt'] : new Date().toISOString(),
    ...(typeof d['bundleId'] === 'string' ? { bundleId: d['bundleId'] } : {}),
    messages,
  };
}

export async function getConversation(id: string): Promise<Conversation | null> {
  try {
    return normalize(JSON.parse(await readFile(conversationPath(id), 'utf-8')), id);
  } catch {
    return null;
  }
}

function titleFrom(text: string): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > 20 ? `${t.slice(0, 20)}…` : t;
}

export async function createConversation(opts: { bundleId?: string } = {}): Promise<Conversation> {
  const now = new Date().toISOString();
  const conv: Conversation = {
    id: newId(),
    title: '',
    createdAt: now,
    updatedAt: now,
    ...(opts.bundleId ? { bundleId: opts.bundleId } : {}),
    messages: [],
  };
  await writeAtomic(conversationPath(conv.id), conv);
  await pruneOldConversations();
  return conv;
}

/** 写链：同一会话串行，避免并发回合互相覆盖 */
const chains = new Map<string, Promise<unknown>>();

export async function appendMessage(
  id: string,
  msg: { role: 'user' | 'assistant'; content: string; cards?: StoredCard[] },
): Promise<Conversation> {
  const content = String(msg.content ?? '');
  const run = (chains.get(id) ?? Promise.resolve()).then(async () => {
    const conv = (await getConversation(id)) ?? (await createConversation());
    const now = new Date().toISOString();
    conv.messages.push({
      id: `m_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
      role: msg.role,
      content,
      createdAt: now,
      ...(msg.cards && msg.cards.length > 0 ? { cards: msg.cards } : {}),
    });
    if (conv.messages.length > MAX_MESSAGES) conv.messages = conv.messages.slice(-MAX_MESSAGES);
    if (!conv.title && msg.role === 'user') conv.title = titleFrom(content);
    conv.updatedAt = now;
    await writeAtomic(conversationPath(conv.id), conv);
    return conv;
  });
  chains.set(id, run.catch(() => undefined));
  return run;
}

/**
 * 一次性迁移：旧版本没有作用域的会话，若首条用户消息里带文件路径（用户常写
 * 「总结下这篇文章 /path/.../draft-v1.md」），就按路径补出作用域，避免升级后
 * 这些对话「找不到入口」。
 */
export async function migrateUnscopedConversations(): Promise<number> {
  const all = await allConversations();
  let moved = 0;
  for (const conv of all) {
    if (conv.bundleId) continue;
    const firstUser = conv.messages.find((m) => m.role === 'user');
    if (!firstUser) continue;
    const match = /(\/[^\s"'）)]+?\.md)/.exec(firstUser.content);
    if (!match) continue;
    const file = match[1] as string;
    const idx = file.indexOf('/04-article/');
    conv.bundleId = idx >= 0 ? `bundle:${file.slice(0, idx)}` : `file:${file}`;
    await writeAtomic(conversationPath(conv.id), conv);
    moved += 1;
  }
  return moved;
}

/** 按作用域（bundle:<dir> 或 file:<path>）找最近一条会话；没有返回 null */
export async function conversationForScope(scope: string): Promise<Conversation | null> {
  const all = await allConversations();
  return all.find((c) => c.bundleId === scope) ?? null;
}

/** 把已有会话绑定到作用域（首次发消息时补绑定） */
export async function linkConversation(id: string, scope: string): Promise<void> {
  const conv = await getConversation(id);
  if (!conv || conv.bundleId === scope) return;
  conv.bundleId = scope;
  await writeAtomic(conversationPath(conv.id), conv);
}

async function allConversations(): Promise<Conversation[]> {
  let names: string[] = [];
  try {
    names = (await readdir(conversationsDir())).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: Conversation[] = [];
  for (const name of names) {
    const conv = await getConversation(name.replace(/\.json$/, ''));
    if (conv) out.push(conv);
  }
  out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return out;
}

export async function latestConversation(): Promise<Conversation | null> {
  let names: string[] = [];
  try {
    names = (await readdir(conversationsDir())).filter((n) => n.endsWith('.json'));
  } catch {
    return null;
  }
  const withTime: Array<{ name: string; mtime: number }> = [];
  for (const name of names) {
    try {
      withTime.push({ name, mtime: (await stat(path.join(conversationsDir(), name))).mtimeMs });
    } catch {
      // 读不到就跳过
    }
  }
  withTime.sort((a, b) => b.mtime - a.mtime);
  for (const entry of withTime) {
    const id = entry.name.replace(/\.json$/, '');
    const conv = await getConversation(id);
    if (conv) return conv;
  }
  return null;
}

async function pruneOldConversations(): Promise<void> {
  let names: string[] = [];
  try {
    names = (await readdir(conversationsDir())).filter((n) => n.endsWith('.json'));
  } catch {
    return;
  }
  if (names.length <= MAX_CONVERSATIONS) return;
  const entries: Array<{ path: string; mtime: number }> = [];
  for (const name of names) {
    const full = path.join(conversationsDir(), name);
    try {
      entries.push({ path: full, mtime: (await stat(full)).mtimeMs });
    } catch {
      // 忽略
    }
  }
  entries.sort((a, b) => a.mtime - b.mtime);
  for (const entry of entries.slice(0, entries.length - MAX_CONVERSATIONS)) {
    await unlink(entry.path).catch(() => undefined);
  }
}
