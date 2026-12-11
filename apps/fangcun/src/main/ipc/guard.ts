import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ZodType } from 'zod';
import { appendAudit } from '../audit';
import { isAllowedSenderFrameUrl } from './senderPolicy';
import { describeIssues } from './schemas';

/**
 * IPC 守卫（F4）：把「来源校验 + 参数 schema」收成唯一入口。
 * 主进程别处不许直接 ipcMain.handle —— 绕过守卫的通道会变成「来源不可信 + 参数无上限」的后门。
 *
 * 被拒时两件事同时发生：
 *   ① 回渲染进程 `{ ok:false, code:'forbidden_sender'|'invalid_params', error }`（可展示、可断言）；
 *   ② 落一条审计 `ipc.rejected`（谁在什么时候打了哪条通道、被拒原因）。
 */

export type IpcRejectionCode = 'forbidden_sender' | 'invalid_params';

export interface IpcRejection {
  ok: false;
  code: IpcRejectionCode;
  error: string;
}

let rejected = 0;
const recent: Array<{ channel: string; code: IpcRejectionCode; at: string }> = [];

/** 供状态/冒烟查看：累计被拒次数与最近几条（不保存参数内容，避免把可疑载荷留在内存） */
export function ipcRejectionSnapshot(): { count: number; recent: Array<{ channel: string; code: IpcRejectionCode; at: string }> } {
  return { count: rejected, recent: recent.slice(-5) };
}

/**
 * 打包模式下的合法文档 URL：main 产物在 out/main，renderer 文档在 out/renderer/index.html。
 * 用 __dirname 算而不是硬编码，才能在 dev（out/main 未打包）与 preview/打包两种布局下都对。
 */
function packagedRendererUrl(): string {
  return pathToFileURL(path.join(__dirname, '../renderer/index.html')).toString();
}

function senderAllowed(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const url = event.senderFrame?.url;
  return isAllowedSenderFrameUrl(url ?? undefined, {
    devRendererUrl: process.env['ELECTRON_RENDERER_URL'],
    packagedRendererUrl: packagedRendererUrl(),
  });
}

async function rejectInvoke(channel: string, code: IpcRejectionCode, error: string): Promise<IpcRejection> {
  rejected += 1;
  const at = new Date().toISOString();
  recent.push({ channel, code, at });
  if (recent.length > 20) recent.shift();
  const detail = `${channel}: ${code} — ${error}`.slice(0, 240);
  process.stdout.write(`[ipc] rejected ${detail}\n`);
  await appendAudit({ actor: 'system', action: 'ipc.rejected', detail });
  return { ok: false, code, error };
}

/** 带参数 schema 的 invoke 通道 */
export function handle<T>(
  channel: string,
  schema: ZodType<T>,
  fn: (payload: T, event: IpcMainInvokeEvent) => unknown,
): void {
  ipcMain.handle(channel, async (event, raw: unknown) => {
    if (!senderAllowed(event)) return rejectInvoke(channel, 'forbidden_sender', '调用来源不是本应用渲染进程');
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return rejectInvoke(channel, 'invalid_params', describeIssues(parsed.error));
    return fn(parsed.data, event as IpcMainInvokeEvent);
  });
}

/** 无参数 invoke 通道（只做来源校验） */
export function handleVoid(channel: string, fn: (event: IpcMainInvokeEvent) => unknown): void {
  ipcMain.handle(channel, async (event) => {
    if (!senderAllowed(event)) return rejectInvoke(channel, 'forbidden_sender', '调用来源不是本应用渲染进程');
    return fn(event as IpcMainInvokeEvent);
  });
}

/** send 通道：无回执，被拒时只审计（不静默吞掉来源异常） */
export function on(channel: string, fn: (event: IpcMainEvent) => void): void {
  ipcMain.on(channel, (event) => {
    if (!senderAllowed(event)) {
      void rejectInvoke(channel, 'forbidden_sender', 'send 通道来源不可信');
      return;
    }
    fn(event as IpcMainEvent);
  });
}
