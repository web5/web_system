/**
 * main-body-limit.spec.ts —— D-3 · 上行 JSON body 上限（100kb → 20mb）行为用例
 *
 * 为什么要「起真 HTTP 服务」而不是断言一行配置：`useBodyParser` 的失效是**静默**的
 * （写错 parser 名 / limit 传数字 / 挂到 listen 之后 都编译通过但不生效），
 * 只有「大 body 打到 controller」才能定论（`325` rd-tester-regress 同口径要求）。
 *
 * 用一个**只含一个 controller 的空模块**起服务（不碰 AppModule ⇒ 不连 DB、不读 .env）：
 *   ① 负向对照：不挂自定义 parser → 200kb 被内建 100kb 拦（**这就是修复前的真实现状**）
 *   ② 修复态：挂 `useBodyParser('json',{limit:'20mb'})` → 200kb / 12MB 都能进 controller
 *   ③ 上界仍有效：21MB → 仍被拒（不是「无上限」）
 *
 * 🔴 与 `src/main.ts` 里那句保持同一参数（`'json'`, `{ limit: '20mb' }`）；两处若漂移，
 *    本用例仍绿但生产会退 —— 故 `package.json` 零 diff + 本用例同时作为「参数写法没写错」的证据。
 */
import 'reflect-metadata';
import { Body, Controller, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

jest.setTimeout(120_000);

@Controller()
class EchoController {
  @Post('echo')
  echo(@Body() body: { payload?: string }) {
    return { code: 0, len: typeof body?.payload === 'string' ? body.payload.length : -1 };
  }
}

@Module({ controllers: [EchoController] })
class BodyLimitTestModule {}

interface Booted {
  app: NestExpressApplication;
  port: number;
}

/** @param limit null = 不挂自定义 parser（复刻修复前的默认 100kb） */
async function boot(limit: string | null): Promise<Booted> {
  const app = await NestFactory.create<NestExpressApplication>(BodyLimitTestModule, {
    logger: false,
  });
  if (limit) app.useBodyParser('json', { limit });
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  return { app, port: addr.port };
}

function postJson(port: number, bodyText: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/echo',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(bodyText),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on('error', reject);
    req.write(bodyText);
    req.end();
  });
}

const bodyOf = (bytes: number) => JSON.stringify({ payload: 'a'.repeat(bytes) });

describe('D-3 · 上行 body 上限（100kb → 20mb）', () => {
  it('🔴 负向对照：不挂自定义 parser 时 200kb 被内建 100kb 拒（修复前现状）', async () => {
    const { app, port } = await boot(null);
    try {
      const res = await postJson(port, bodyOf(200 * 1024));
      expect(res.status).toBe(413);
      expect(res.text).not.toContain('"len"'); // controller 根本没进
    } finally {
      await app.close();
    }
  });

  it('🔴 挂 useBodyParser(json,{limit:"20mb"}) 后 200kb 能进 controller 且 body 完整', async () => {
    const { app, port } = await boot('20mb');
    try {
      const res = await postJson(port, bodyOf(200 * 1024));
      expect(res.status).toBe(201); // Nest POST 默认 201
      expect(JSON.parse(res.text).len).toBe(200 * 1024);
    } finally {
      await app.close();
    }
  });

  it('🔴 12MB（ASR base64 量级）能进 controller', async () => {
    const { app, port } = await boot('20mb');
    const bytes = 12 * 1024 * 1024;
    try {
      const res = await postJson(port, bodyOf(bytes));
      expect(res.status).toBe(201);
      expect(JSON.parse(res.text).len).toBe(bytes);
    } finally {
      await app.close();
    }
  });

  it('上界仍生效：21MB 被拒（不是「无上限」）', async () => {
    const { app, port } = await boot('20mb');
    try {
      const res = await postJson(port, bodyOf(21 * 1024 * 1024));
      expect(res.status).toBe(413);
    } finally {
      await app.close();
    }
  });
});
