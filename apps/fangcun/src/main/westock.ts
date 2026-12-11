import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * 单次 CLI 调用的硬上限。
 * 12 秒：行情/资金流通常 1–2 秒，但 `notice list` 冷启动偶尔 8 秒以上（实测踩到），
 * 8 秒会把「慢」误判成「失败」，UI 上表现为「点了没反应」。
 */
export const WESTOK_TIMEOUT_MS = 12000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * 调本机 westock CLI（腾讯自选股，skill `橙子量化` 的规范路由）。
 *
 * 安全边界（与 data.quote 一致）：固定二进制路径、无 shell、参数由调用方白名单校验、
 * 超时 + 输出上限。这里只管「跑一次拿 stdout」，解析归各工具。
 */
export async function runWestock(bin: string, args: string[], timeoutMs = WESTOK_TIMEOUT_MS): Promise<string> {
  const attempt = async (): Promise<string> => {
    const { stdout } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      encoding: 'utf-8',
    });
    return String(stdout ?? '');
  };
  try {
    return await attempt();
  } catch (err) {
    // 🔴 冷启动实测会偶发超时（第一次调用要加载数据字典）；超时重试一次再报错，
    //    否则一次抖动会被上层当成「无数据」，再兜底到别的源，错因就糊了。
    const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
    const timedOut = e.killed === true || e.signal === 'SIGTERM';
    if (!timedOut) throw err;
    await new Promise((r) => setTimeout(r, 300));
    try {
      return await attempt();
    } catch {
      throw new Error(
        `westock CLI 超时（${Math.round(timeoutMs / 1000)}s，已重试一次）：${bin} ${args.join(' ')}。` +
          '资产/公告/资金流可能正在发布或本机网络抖动，稍后重试。',
      );
    }
  }
}

/** 代码白名单：任何非 sh/sz/bj + 6 位的参数都不许进子进程 */
export function assertWestockCode(code: string): void {
  if (!/^(sh|sz|bj)\d{6}$/.test(code)) throw new Error(`非法代码进入子进程：${code}`);
}
