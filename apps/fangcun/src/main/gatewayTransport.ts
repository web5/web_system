import http from 'node:http';
import https from 'node:https';

/**
 * gateway 通道的 HTTP/SSE 传输层（`node:http`，不用 fetch）。
 *
 * 🔴 为什么不能用 fetch（2026-12-10 实测踩到）：
 *   web_system gateway 固定监听 **6000**，而 WHATWG Fetch 规范有一张「blocked ports」清单，
 *   **6000 就在里面（X11）**。Node/undici 与 Chromium 都照此执行 —— `fetch('http://localhost:6000/…')`
 *   直接抛 `TypeError: fetch failed`，cause 是 `bad port`，跟服务通不通完全无关
 *   （同一时刻 `curl localhost:6000/health` 是 200）。
 *   `node:http` 没有这张黑名单，所以 gateway 通道单独走这条传输。
 *
 * 契约：
 *   - 2xx → 返回 `stream`（逐块 utf8 字符串），可直接喂给 `@fangcun/collab` 的 streamSse；
 *   - 非 2xx → 读完（限 4KB）错误体后抛错，错误信息里带状态码与片段；
 *   - 网络错误/超时/调用方 abort → 抛出对应错误（abort 的 name 保持 AbortError）。
 */

export interface SsePostOptions {
  headers?: Record<string, string>;
  body: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SsePostResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** 响应体逐块（utf8 字符串） */
  stream: AsyncIterable<string>;
}

const ERROR_BODY_LIMIT = 4096;

export async function postSse(urlString: string, options: SsePostOptions): Promise<SsePostResult> {
  const url = new URL(urlString);
  const client = url.protocol === 'https:' ? https : http;
  const timeoutMs = options.timeoutMs ?? 30_000;

  // 调用方的 abort + 自身超时，任一触发都要断掉请求
  const signals: AbortSignal[] = [];
  if (options.signal) signals.push(options.signal);
  signals.push(AbortSignal.timeout(timeoutMs));
  const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);

  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('请求已取消');
  }

  return await new Promise<SsePostResult>((resolve, reject) => {
    const req = client.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            if (body.length < ERROR_BODY_LIMIT) body += chunk;
          });
          res.on('end', () => {
            reject(new Error(`gateway HTTP ${status}${body ? `：${body.slice(0, 300)}` : ''}`));
          });
          res.on('error', (err) => reject(err));
          return;
        }

        res.setEncoding('utf8');
        resolve({
          status,
          headers: res.headers,
          stream: res as unknown as AsyncIterable<string>,
        });
      },
    );

    const onAbort = (): void => {
      const reason = signal.reason instanceof Error ? signal.reason : new Error('请求已取消');
      req.destroy(reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    req.on('error', (err) => {
      // AbortError 要原样冒泡：上层据此区分「用户取消」与「通道故障」
      reject(err);
    });
    req.on('close', () => signal.removeEventListener('abort', onAbort));

    req.write(options.body);
    req.end();
  });
}

/** 普通 JSON POST（node:http/https）：绕开 fetch 的 blocked-ports，也不消费 SSE。 */
export async function postJsonHttp(
  urlString: string,
  body: string,
  timeoutMs = 12_000,
): Promise<{ status: number; text: string }> {
  const url = new URL(urlString);
  const client = url.protocol === 'https:' ? https : http;
  return await new Promise((resolve, reject) => {
    const req = client.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          // gateway 对 chunked 请求会回 400；显式长度
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          if (text.length < 200_000) text += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('账号服务超时')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}
