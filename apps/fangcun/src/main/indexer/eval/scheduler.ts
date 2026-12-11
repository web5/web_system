import type { DatabaseSync } from 'node:sqlite';
import { scoreOnce, type ScoreOnceResult } from './run';

/**
 * 评测调度（spec fangcun-index-evaluation FR-7/FR-8 的运行时机）。
 *
 * 只跑**免费**的判分；出题与 Index Lift 都要花 token，必须显式触发（工具/按钮）。
 * 首次延后 10 分钟、之后每 24 小时一次：启动时别和用户抢 IO，也别一开机就烧 CPU。
 */

export interface EvalSchedulerOptions {
  db: DatabaseSync;
  /** 首次延迟（默认 10 分钟） */
  firstDelayMs?: number;
  /** 间隔（默认 24 小时） */
  intervalMs?: number;
  /** 判分实现（测试注入；默认 scoreOnce） */
  score?: (db: DatabaseSync) => ScoreOnceResult | null;
  onScore?: (result: ScoreOnceResult) => void;
  onError?: (err: unknown) => void;
}

export interface EvalScheduler {
  stop: () => void;
  /** 立刻跑一次（测试/手动） */
  runNow: () => void;
}

export function startEvalScheduler(opts: EvalSchedulerOptions): EvalScheduler {
  const firstDelayMs = Math.max(0, opts.firstDelayMs ?? 10 * 60 * 1000);
  const intervalMs = Math.max(60_000, opts.intervalMs ?? 24 * 60 * 60 * 1000);
  const score = opts.score ?? scoreOnce;
  let stopped = false;

  const run = (): void => {
    if (stopped) return;
    try {
      const res = score(opts.db);
      if (res) opts.onScore?.(res);
    } catch (err) {
      opts.onError?.(err);
    }
  };

  const first = setTimeout(run, firstDelayMs);
  const timer = setInterval(run, intervalMs);
  // 不让定时器 hold 住进程退出
  first.unref?.();
  timer.unref?.();

  return {
    stop: (): void => {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
    },
    runNow: (): void => run(),
  };
}
