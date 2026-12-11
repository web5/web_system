import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  activeMemoriesForInjection,
  confirmMemory,
  forgetMemory,
  listMemories,
  proposeMemory,
  rejectMemory,
} from './memory';

let dbPath = '';

beforeEach(async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fangcun-mem-'));
  dbPath = path.join(dir, 'index.db');
});
afterEach(async () => {
  if (dbPath) await rm(path.dirname(dbPath), { recursive: true, force: true });
});

describe('长期记忆', () => {
  it('提议是 pending，确认后才 active', () => {
    const entry = proposeMemory({ kind: 'preference', text: '写文章先给结论', subject: '作者', predicate: '偏好', object: '先结论' }, dbPath);
    expect(entry.status).toBe('pending');
    expect(listMemories(dbPath).pending).toHaveLength(1);
    expect(listMemories(dbPath).active).toHaveLength(0);

    confirmMemory(entry.id, dbPath);
    expect(listMemories(dbPath).active).toHaveLength(1);
    expect(listMemories(dbPath).pending).toHaveLength(0);
  });

  it('拒绝归档，不再注入', () => {
    const entry = proposeMemory({ text: '这是一条会被拒绝的记忆' }, dbPath);
    expect(rejectMemory(entry.id, dbPath)).toBe(true);
    expect(activeMemoriesForInjection(10, dbPath)).toHaveLength(0);
  });

  it('注入只取 active + normal；sensitive 不注入', () => {
    const a = proposeMemory({ text: 'normal 记忆' }, dbPath);
    const b = proposeMemory({ text: 'sensitive 记忆', sensitivity: 'sensitive' }, dbPath);
    confirmMemory(a.id, dbPath);
    confirmMemory(b.id, dbPath);
    const injected = activeMemoriesForInjection(10, dbPath);
    expect(injected.map((e) => e.text)).toEqual(['normal 记忆']);
  });

  it('secret 不写库', () => {
    expect(() => proposeMemory({ text: 'x', sensitivity: 'secret' }, dbPath)).toThrow(/secret/);
  });

  it('forget 删除', () => {
    const entry = proposeMemory({ text: '待删除记忆' }, dbPath);
    expect(forgetMemory(entry.id, dbPath)).toBe(true);
    expect(listMemories(dbPath).pending).toHaveLength(0);
  });

  it('空内容拒绝', () => {
    expect(() => proposeMemory({ text: '   ' }, dbPath)).toThrow(/不能为空/);
  });
});

describe('写入前去重', () => {
  it('相同内容第二次提议 → 返回已有条目，不新增', () => {
    const a = proposeMemory({ text: '作者写文章偏好先给结论，再给证据' }, dbPath);
    const b = proposeMemory({ text: '作者写文章偏好先给结论，再给证据。' }, dbPath);
    expect(b.duplicate).toBe(true);
    expect(b.id).toBe(a.id);
    expect(listMemories(dbPath).pending).toHaveLength(1);
  });

  it('近义改写（先给结论/再展开论据）也识别为重复', () => {
    proposeMemory({ text: '作者写文章时要求先给结论，再展开论据。' }, dbPath);
    const b = proposeMemory({ text: '作者写文章偏好先给结论，再给证据。' }, dbPath);
    expect(b.duplicate).toBe(true);
    expect(listMemories(dbPath).pending).toHaveLength(1);
  });

  it('不同主题不误判', () => {
    proposeMemory({ text: '作者偏好用蓝色标记风险项' }, dbPath);
    const b = proposeMemory({ text: '作者写文章先给结论再给证据' }, dbPath);
    expect(b.duplicate).toBeFalsy();
    expect(listMemories(dbPath).pending).toHaveLength(2);
  });
});
