import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendMessage,
  conversationForScope,
  conversationsDir,
  migrateUnscopedConversations,
  createConversation,
  getConversation,
  latestConversation,
  linkConversation,
} from './conversations';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'fangcun-conv-'));
  process.env['SCENARIO_APP_DIR'] = dir;
});
afterEach(async () => {
  delete process.env['SCENARIO_APP_DIR'];
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('会话存储', () => {
  it('创建 → 追加 → 读取；标题取首条用户消息前 20 字', async () => {
    const conv = await createConversation();
    await appendMessage(conv.id, { role: 'user', content: '这是一个很长很长很长很长很长很长的用户问题' });
    const loaded = await getConversation(conv.id);
    expect(loaded?.messages).toHaveLength(1);
    expect(loaded?.title.endsWith('…')).toBe(true);
    expect(loaded?.title.length).toBeLessThanOrEqual(21);
  });

  it('latestConversation 取最近更新的一条', async () => {
    await createConversation();
    await new Promise((r) => setTimeout(r, 10));
    const b = await createConversation();
    await appendMessage(b.id, { role: 'user', content: '新的' });
    const latest = await latestConversation();
    expect(latest?.id).toBe(b.id);
    expect(latest?.messages[0]?.content).toBe('新的');
  });

  it('文件损坏时跳过并返回 null，不抛异常', async () => {
    const conv = await createConversation();
    await writeFile(path.join(conversationsDir(), `${conv.id}.json`), '{ broken', 'utf-8');
    expect(await getConversation(conv.id)).toBeNull();
    expect(await latestConversation()).toBeNull();
  });

  it('文件权限 600', async () => {
    const conv = await createConversation();
    const st = await import('node:fs/promises').then((m) => m.stat(path.join(conversationsDir(), `${conv.id}.json`)));
    expect(st.mode & 0o777).toBe(0o600);
  });

  it('超过 400 条时保留最近 400 条', async () => {
    const conv = await createConversation();
    for (let i = 0; i < 405; i += 1) {
      await appendMessage(conv.id, { role: i % 2 === 0 ? 'user' : 'assistant', content: `m${i}` });
    }
    const loaded = await getConversation(conv.id);
    expect(loaded?.messages).toHaveLength(400);
    expect(loaded?.messages.at(-1)?.content).toBe('m404');
  });

  it('非法会话 id 返回 null（防路径穿越，不抛给调用方）', async () => {
    expect(await getConversation('../etc/passwd' as string)).toBeNull();
  });

  it('目录不存在时 latest 返回 null', async () => {
    await rm(conversationsDir(), { recursive: true, force: true });
    expect(await latestConversation()).toBeNull();
  });
});

describe('按文档作用域切会话', () => {
  it('不同文档各自一条会话，互不串', async () => {
    const a = await createConversation({ bundleId: 'bundle:/space/30-创作与产物/doc-a' });
    const b = await createConversation({ bundleId: 'bundle:/space/30-创作与产物/doc-b' });
    await appendMessage(a.id, { role: 'user', content: 'A 的问题' });
    await appendMessage(b.id, { role: 'user', content: 'B 的问题' });

    const gotA = await conversationForScope('bundle:/space/30-创作与产物/doc-a');
    const gotB = await conversationForScope('bundle:/space/30-创作与产物/doc-b');
    expect(gotA?.messages[0]?.content).toBe('A 的问题');
    expect(gotB?.messages[0]?.content).toBe('B 的问题');
    expect(gotA?.id).not.toBe(gotB?.id);
  });

  it('未绑定会话可补绑定；找不到 scope 返回 null', async () => {
    const conv = await createConversation();
    await linkConversation(conv.id, 'file:/tmp/a.md');
    expect((await conversationForScope('file:/tmp/a.md'))?.id).toBe(conv.id);
    expect(await conversationForScope('file:/tmp/none.md')).toBeNull();
  });
});

describe('旧会话迁移（按路径补作用域）', () => {
  it('首条消息带 draft 路径 → 绑定到 bundle 作用域', async () => {
    const conv = await createConversation();
    await appendMessage(conv.id, {
      role: 'user',
      content: '总结下这篇文章 /space/30-创作与产物/doc-1/04-article/draft-v2.md',
    });
    expect(await migrateUnscopedConversations()).toBe(1);
    expect((await conversationForScope('bundle:/space/30-创作与产物/doc-1'))?.id).toBe(conv.id);
  });

  it('无路径的旧会话保持原样，不重复迁移', async () => {
    const conv = await createConversation();
    await appendMessage(conv.id, { role: 'user', content: '你好' });
    expect(await migrateUnscopedConversations()).toBe(0);
    expect(await migrateUnscopedConversations()).toBe(0);
  });
});

describe('回合卡片持久化（工具/改稿）', () => {
  it('assistant 消息可带 cards，读回不丢', async () => {
    const conv = await createConversation();
    await appendMessage(conv.id, { role: 'user', content: '查一下 600309' });
    await appendMessage(conv.id, {
      role: 'assistant',
      content: '万华化学 69.9',
      cards: [
        { kind: 'tool', name: 'data.quote', ok: true, input: '{"codes":["600309"]}', output: '{"ok":true}', as_of: '2026-12-11T00:00:00Z' },
        { kind: 'proposal', edits: [{ find: '这个结论非常明显', replace: '结论偏多' }], reason: '更克制' },
      ],
    });
    const loaded = await getConversation(conv.id);
    const assistant = loaded?.messages.find((m) => m.role === 'assistant');
    expect(assistant?.cards).toHaveLength(2);
    expect(assistant?.cards?.[0]?.kind).toBe('tool');
    expect(assistant?.cards?.[1]?.kind).toBe('proposal');
  });

  it('非法 cards 被丢弃，不影响消息', async () => {
    const conv = await createConversation();
    await appendMessage(conv.id, { role: 'user', content: 'hi' });
    const raw = JSON.parse(await readFile(path.join(conversationsDir(), `${conv.id}.json`), 'utf-8'));
    raw.messages.push({ id: 'm_x', role: 'assistant', content: 'ok', createdAt: raw.createdAt, cards: [{ kind: 'nope' }] });
    await writeFile(path.join(conversationsDir(), `${conv.id}.json`), JSON.stringify(raw), 'utf-8');
    const loaded = await getConversation(conv.id);
    expect(loaded?.messages.at(-1)?.cards ?? []).toHaveLength(0);
  });
});
