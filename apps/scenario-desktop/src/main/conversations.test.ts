import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendMessage,
  conversationsDir,
  createConversation,
  getConversation,
  latestConversation,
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
