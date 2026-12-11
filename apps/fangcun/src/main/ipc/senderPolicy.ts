/**
 * IPC 发送方判定（纯函数，零 electron 依赖 → 可单测）。
 *
 * 03/07 §3.1 的要求是「所有 IPC handler 校验 event.senderFrame.url 是否属于本应用」。
 * 本应用只有两种合法来源：
 *   - dev：electron-vite 起的 renderer dev server（`ELECTRON_RENDERER_URL`，端口可能变，按 origin 比）；
 *   - 打包：`file://…/out/renderer/index.html`（精确到路径，不是「包含 /out/renderer/ 就算」）。
 * 其余一律拒绝：devtools://、about:blank、data:、javascript:、外部站点、任意本地文件。
 */
export interface SenderPolicyOptions {
  /** dev 模式的 renderer 基址（electron-vite 注入） */
  devRendererUrl?: string | undefined;
  /** 打包模式下列表文档的 file:// URL（主进程按 __dirname 算出来传进来） */
  packagedRendererUrl?: string | undefined;
}

export function isAllowedSenderFrameUrl(rawUrl: string | undefined | null, opts: SenderPolicyOptions = {}): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return false;
  const url = rawUrl.trim();
  if (url === 'about:blank') return false;
  if (/^(javascript|data|blob|devtools|chrome-extension):/i.test(url)) return false;

  if (opts.devRendererUrl) {
    try {
      return new URL(url).origin === new URL(opts.devRendererUrl).origin;
    } catch {
      return false;
    }
  }

  if (opts.packagedRendererUrl) {
    try {
      // file:// 的 origin 是 "null"，只能按去掉 hash/query 的完整路径比
      const target = new URL(url);
      const expected = new URL(opts.packagedRendererUrl);
      return target.protocol === 'file:' && target.pathname === expected.pathname;
    } catch {
      return false;
    }
  }

  // 兜底：没给期望路径时只认 out/renderer 文档（调用方应当显式给出 packagedRendererUrl）
  return url.startsWith('file://') && url.includes('/out/renderer/');
}
