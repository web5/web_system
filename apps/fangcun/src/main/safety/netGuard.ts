/**
 * 出网白名单（07 §5：外部 HTTP **默认拒绝**，需域名白名单）。
 *
 * F2 收的是「渲染层能不能加载脚本」，这一层收的是「主进程能不能往外打」——
 * 两道口子缺一个，模型被诱导时就能把本地内容 POST 出去。
 *
 * 规则：
 *   - 只允许 https；
 *   - host 必须精确命中白名单（不做后缀通配：`eviltimg.cn` 不能借 `gtimg.cn` 混进来）；
 *   - URL 里不许带账号密码；
 *   - 端口只能是默认 443（防止白名单域名被打到奇怪端口上）。
 */

/** data.quote 的唯一出网目标（腾讯行情快照，公开、免凭证） */
export const ALLOWED_HTTP_HOSTS: ReadonlySet<string> = new Set(['qt.gtimg.cn']);

export type UrlDecision = { ok: true; url: URL } | { ok: false; error: string };

export function assertAllowedHttpUrl(rawUrl: string, hosts: ReadonlySet<string> = ALLOWED_HTTP_HOSTS): UrlDecision {
  let url: URL;
  try {
    url = new URL(String(rawUrl ?? ''));
  } catch {
    return { ok: false, error: `非法 URL：${String(rawUrl).slice(0, 120)}` };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, error: `拒绝出网：只允许 https（收到 ${url.protocol}）` };
  }
  if (url.username || url.password) {
    return { ok: false, error: '拒绝出网：URL 不允许携带账号密码' };
  }
  if (url.port && url.port !== '443') {
    return { ok: false, error: `拒绝出网：只允许默认端口 443（收到 ${url.port}）` };
  }
  const host = url.hostname.toLowerCase();
  if (!hosts.has(host)) {
    return {
      ok: false,
      error: `拒绝出网：host 不在白名单（${host}；允许：${[...hosts].join(', ')}）`,
    };
  }
  return { ok: true, url };
}
