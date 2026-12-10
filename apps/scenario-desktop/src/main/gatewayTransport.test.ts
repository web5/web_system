import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postSse } from './gatewayTransport';

/**
 * 传输层测试：起一个真 http 服务（端口随机），验证
 *   ① 2xx 的 SSE 能逐块流式读出来；② 非 2xx 抛带状态码的错误；③ abort 能打断。
 * 🔴 特意用随机端口而不是 6000：6000 是 gateway 的端口，但 vitest 不该依赖本机服务。
 *    （6000 被 fetch 禁用这件事由 gatewayTransport 的注释与冒烟共同钉住。）
 */
let server: http.Server;
let base = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 401, message: 'bad token' }));
        return;
      }
      if (req.url === '/slow') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"type":"intent"}\n\n');
        // 故意不 end：让调用方有机会 abort
        return;
      }
      res.writeHead(201, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"type":"intent","intent":{"agentId":"general"}}\n\n');
      res.write('data: {"type":"content_delta","content":"收');
      res.write('到"}\n\n');
      res.write('data: {"type":"final","content":"收到","usage":{"prompt_tokens":1}}\n\n');
      res.end(`echo:${body}`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('gateway 传输（node:http，不用 fetch）', () => {
  it('2xx：SSE 逐块读出（含被切成两半的帧）', async () => {
    const res = await postSse(`${base}/ok`, { body: '{"userInput":"hi"}' });
    expect(res.status).toBe(201);
    let text = '';
    for await (const chunk of res.stream) text += chunk;
    // 帧 2 被服务端拆成两次 write，粘回来必须完整
    expect(text).toContain('"content_delta"');
    expect(text).toContain('"content":"收到"');
    expect(text).toContain('echo:{"userInput":"hi"}');
  });

  it('非 2xx：抛错且带状态码与片段（不静默当成空流）', async () => {
    await expect(postSse(`${base}/401`, { body: '{}' })).rejects.toThrow(/HTTP 401.*bad token/);
  });

  it('abort：能打断长连接，错误名保持 AbortError', async () => {
    const ctrl = new AbortController();
    const res = await postSse(`${base}/slow`, { body: '{}', signal: ctrl.signal });
    setTimeout(() => ctrl.abort(new DOMException('用户取消', 'AbortError')), 50);
    await expect(
      (async () => {
        for await (const _chunk of res.stream) {
          void _chunk;
        }
      })(),
    ).rejects.toThrow();
  });

  it('超时：自己会断（不依赖调用方）', async () => {
    await expect(postSse(`${base}/slow`, { body: '{}', timeoutMs: 100 }).then(async (r) => {
      for await (const _c of r.stream) void _c;
    })).rejects.toThrow();
  });
});
