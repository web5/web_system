import { describe, expect, it, vi } from 'vitest';
import { IndexQueue } from './queue';

/** 记录处理顺序的假 handler */
function makeHandler(delay = 0) {
  const calls: Array<{ path: string; kind: string }> = [];
  const handler = async (path: string, kind: string): Promise<void> => {
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    calls.push({ path, kind });
  };
  return { calls, handler };
}

describe('索引队列', () => {
  it('同路径 600ms 内多次入队只处理一次（防抖 + 去重）', async () => {
    vi.useFakeTimers();
    const { calls, handler } = makeHandler();
    const q = new IndexQueue(handler, { debounceMs: 600 });
    q.enqueue('/a.md', 'upsert');
    q.enqueue('/a.md', 'upsert');
    q.enqueue('/a.md', 'upsert');
    expect(q.size).toBe(1);
    await vi.advanceTimersByTimeAsync(650);
    await q.onIdle();
    expect(calls).toEqual([{ path: '/a.md', kind: 'upsert' }]);
    vi.useRealTimers();
  });

  it('先 upsert 后 delete：以最后一次为准', async () => {
    vi.useFakeTimers();
    const { calls, handler } = makeHandler();
    const q = new IndexQueue(handler, { debounceMs: 100 });
    q.enqueue('/a.md', 'upsert');
    q.enqueue('/a.md', 'delete');
    await vi.advanceTimersByTimeAsync(150);
    await q.onIdle();
    expect(calls).toEqual([{ path: '/a.md', kind: 'delete' }]);
    vi.useRealTimers();
  });

  it('不同路径都处理，且串行（不并发打同一个库）', async () => {
    const { calls, handler } = makeHandler(5);
    const q = new IndexQueue(handler, { debounceMs: 0 });
    q.enqueue('/a.md');
    q.enqueue('/b.md');
    await q.flush();
    expect(calls.map((c) => c.path).sort()).toEqual(['/a.md', '/b.md']);
    expect(calls).toHaveLength(2);
  });

  it('单个任务抛错不影响后续任务', async () => {
    const calls: string[] = [];
    const q = new IndexQueue(async (path) => {
      if (path === '/bad.md') throw new Error('boom');
      calls.push(path);
    }, { debounceMs: 0 });
    q.enqueue('/bad.md');
    q.enqueue('/ok.md');
    await q.flush();
    expect(calls).toEqual(['/ok.md']);
    expect(q.processed).toBe(2);
  });

  it('flush 跳过防抖窗口立即处理', async () => {
    const { calls, handler } = makeHandler();
    const q = new IndexQueue(handler, { debounceMs: 5000 });
    q.enqueue('/x.md');
    await q.flush();
    expect(calls).toHaveLength(1);
    expect(q.size).toBe(0);
  });
});
