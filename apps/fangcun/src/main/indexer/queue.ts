/**
 * 索引队列（spec fangcun-space-index FR-8）：防抖 + 同路径去重 + 串行单写者。
 *
 * 为什么必须有：
 *   - fs.watch 一次保存会连发 2–5 个事件（写临时文件 → rename），不防抖会把同一个文件切 5 遍；
 *   - node:sqlite 是同步 API，两个任务并发写会互相阻塞/撞锁 → 只允许一个写者；
 *   - 全量批次会卡住主进程（起窗/输入） → 每处理 N 个让出一次事件循环。
 */

export type QueueKind = 'upsert' | 'delete';

export type QueueHandler = (filePath: string, kind: QueueKind) => Promise<void>;

export interface QueueOptions {
  /** 同一路径的合并窗口（默认 600ms） */
  debounceMs?: number;
  /** 每处理多少个任务让出一次事件循环（默认 50） */
  yieldEvery?: number;
}

export class IndexQueue {
  private readonly handler: QueueHandler;
  private readonly debounceMs: number;
  private readonly yieldEvery: number;
  /** 还在防抖窗口里的任务：path → 最新类型（后写覆盖先写） */
  private readonly waiting = new Map<string, QueueKind>();
  /** 每个路径的防抖定时器 */
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 已到期、待串行执行的任务 */
  private ready: Array<{ path: string; kind: QueueKind }> = [];
  private running = false;
  private done = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(handler: QueueHandler, opts: QueueOptions = {}) {
    this.handler = handler;
    this.debounceMs = Math.max(0, opts.debounceMs ?? 600);
    this.yieldEvery = Math.max(1, opts.yieldEvery ?? 50);
  }

  /** 入队（同路径合并：delete 后再 upsert 以最后一次为准） */
  enqueue(filePath: string, kind: QueueKind = 'upsert'): void {
    this.waiting.set(filePath, kind);
    const prev = this.timers.get(filePath);
    if (prev) clearTimeout(prev);
    this.timers.set(
      filePath,
      setTimeout(() => {
        this.timers.delete(filePath);
        const latest = this.waiting.get(filePath);
        this.waiting.delete(filePath);
        if (latest) {
          this.ready.push({ path: filePath, kind: latest });
          void this.drain();
        }
      }, this.debounceMs),
    );
  }

  /** 清空（退出/换空间时用） */
  clear(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.waiting.clear();
    this.ready = [];
  }

  /** 待处理总数（含防抖窗口内的） */
  get size(): number {
    return this.ready.length + this.waiting.size;
  }

  /** 已成功处理的任务数（观测用） */
  get processed(): number {
    return this.done;
  }

  /** 跳过防抖立刻处理（测试与退出前收尾用） */
  async flush(): Promise<void> {
    for (const [path, kind] of this.waiting) this.ready.push({ path, kind });
    this.waiting.clear();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    await this.drain();
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      let n = 0;
      while (this.ready.length > 0) {
        const job = this.ready.shift();
        if (!job) break;
        try {
          await this.handler(job.path, job.kind);
        } catch {
          // 单个文件失败不能拖垮队列：计入失败由上层统计
        }
        this.done += 1;
        n += 1;
        if (n % this.yieldEvery === 0) await new Promise<void>((r) => setImmediate(r));
      }
    } finally {
      this.running = false;
      if (this.ready.length === 0 && this.waiting.size === 0) {
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        for (const w of waiters) w();
      }
    }
  }

  /** 队列空时 resolve（测试用） */
  onIdle(): Promise<void> {
    if (this.ready.length === 0 && this.waiting.size === 0 && !this.running) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }
}
