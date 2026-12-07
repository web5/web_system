import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from '@nestjs/common';
import { AppModule } from './app.module';
import { ConfigService } from '@nestjs/config';
import { IndexHtmlService } from './deploy-version/index-html.service';
// P2（2026-09-20）：静态根可配（STATIC_PUBLIC_ROOT），兜底分支也必须用同一份定义
import { PUBLIC_ROOT, assertPublicRoot } from './static/public-root';
// Phase 1（2026-11-04）：资源 URL 配置自检 + CSP 白名单
import { assetConfigFrom, assetOriginHost } from './static/asset-url';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { join, extname } from 'path';
import compression from 'compression';
import helmet from 'helmet';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { json, urlencoded } from 'body-parser';
import { DEFAULT_TRUST_PROXY, applyTrustProxy } from './trust-proxy';

async function bootstrap() {
  // 静态根自检必须早于 Nest 启动：根指错时 fail-fast，而不是让页面 200 + 一行兜底文案
  assertPublicRoot();
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const configService = app.get(ConfigService);
  // 资源 URL 配置自检（Phase 1）：cdn 模式缺带域名 origin / origin 写成相对路径时
  // 直接 fail-fast，避免启动后才发现全站资源 404。
  const assetCfg = assetConfigFrom({
    ASSET_ORIGIN: configService.get('ASSET_ORIGIN'),
    ASSET_URL_MODE: configService.get('ASSET_URL_MODE'),
    ASSET_CSS_APPS: configService.get('ASSET_CSS_APPS'),
  });
  const assetHost = assetOriginHost(assetCfg.origin);
  const assetCsp = assetHost ? [assetHost] : [];
  const logger = new Logger('Gateway');
  if (assetHost) logger.log(`ASSET_ORIGIN=${assetCfg.origin} (mode=${assetCfg.mode})`);
  const indexHtmlService = app.get(IndexHtmlService);

  // ── trust proxy（P0 修复 2026-10-27）────────────────────────────────────
  // 背景（prod 拓扑已实测确认）：公网 nginx(内网 172.16.16.15) → 网关(172.16.16.2:6000)，
  // 且 6000 端口公网不可达 → 唯一允许的直接上游就是 nginx 这台机器。
  // 未开 trust proxy 时 express 的 req.ip 恒等于 nginx 的内网 IP，
  // 导致 @nestjs/throttler 的「每 IP 100 次/分钟」退化成「全站共享一个桶」。
  //
  // 机制（forwarded + proxy-addr）：
  //   forwarded 把地址链构造成 [socket对端, XFF最右, …, XFF最左]（socket 在 index 0）；
  //   proxy-addr 从 index 0 开始判定信任，命中第一个「不可信」就截断，返回截断后**最后一个**。
  //   nginx 用 $proxy_add_x_forwarded_for 追加 → XFF 最右 = 真实客户端 IP，客户端伪造值在更左侧。
  //
  // 为什么用「按代理 IP 白名单」而不是 trust proxy = 1 / true
  // （结论来自真实 express 4.x + 真实 HTTP 请求的实测，不是推断；回归用例见 main.trust-proxy.spec.ts）：
  //   trust = ['172.16.16.15'] → 经 nginx 取到真实客户端 IP；客户端伪造任意层 XFF 均无效；
  //                             直连方不在白名单 → index 0 即被截断 → req.ip = socket 地址，
  //                             伪造 XFF 同样无效；
  //   trust = 1（数字跳数）  → 经 nginx 也能取到真实 IP，但 socket 无论来自谁都落在 index 0
  //                             且被信任 → 直连时客户端自带的 XFF 直接成为 req.ip
  //                             → 直连方可任意伪造 req.ip 绕过限流；
  //   trust = true（全信）   → 返回链上最左的值 = 客户端伪造值 → 限流可被绕过。
  //   ⇒ 只有「代理 IP 白名单」同时满足：取到真实客户端 IP + 伪造无效 + 直连也安全。
  //
  // ⚠️ 不要把 'loopback' 加进信任列表：那会把「本机任意进程」也提升为可信代理
  //    （本机进程的 socket 同样落在 index 0），自带 XFF 即可伪造 req.ip。
  //    保持 loopback 不可信：直连请求 req.ip = 自己的 socket 地址（127.0.0.1 /
  //    压测轮换用的 127.0.0.x），天然分桶，且伪造 XFF 无效。
  // ⚠️ nginx 已启用 upstream keepalive：池化连接上除首条请求外，socket 对端恒为 nginx IP。
  //    所以客户端 IP **只能**来自 X-Forwarded-For，绝不能回落到 socket 地址来分桶。
  const trustProxyRaw = configService.get<string>('TRUST_PROXY', DEFAULT_TRUST_PROXY);
  const trustProxyList = applyTrustProxy(app, trustProxyRaw);
  if (trustProxyList.length === 0) {
    logger.warn('TRUST_PROXY 为空：trust proxy 未启用，req.ip 将恒为直连方地址');
  } else {
    logger.log(`trust proxy enabled: [${trustProxyList.join(', ')}]`);
  }

  // 版本化 index.html：读取 <PUBLIC_ROOT>/<pub>/index.html，注入当前环境/版本元信息（供未来灰度扩展）
  const sendIndex = async (pub: string, req: any, res: any) => {
    try {
      const html = await indexHtmlService.render(pub, req);
      res.setHeader('Cache-Control', 'no-cache');
      return res.type('html').send(html);
    } catch (e) {
      logger.error(`注入 index.html 失败(${pub}): ${e.message}`);
      // ⚠️ 兜底路径必须与 IndexHtmlService / ServeStaticModule 同源（PUBLIC_ROOT）：
      // 早期此处硬编码 `__dirname/../public`，一旦配了 STATIC_PUBLIC_ROOT 外置静态资源，
      // 该分支会指向空目录 → 注入失败时兜底也拿不到文件，直接 404。
      return res.sendFile(join(PUBLIC_ROOT, pub, 'index.html'));
    }
  };

  const port = configService.get('PORT', 6000);
  const host = configService.get('HOST', '0.0.0.0');
  const corsOrigins = configService.get('CORS_ORIGINS', '');
  const publicUrl = configService.get('PUBLIC_URL', '');

  // 安全头（X-Frame-Options, X-Content-Type-Options, HSTS 等）
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // 允许外部 CDN 加载 vue/antd 等共享依赖；unsafe-eval 给 SystemJS（用 Function 构造器）使用。
        // Phase 1：assetCsp 把 ASSET_ORIGIN 的 origin 加进来，否则切 /cdn/ 或真 CDN 后
        // 跨域资源会被 CSP 直接拦掉（同源起步时 assetCsp 为空，与改造前逐字节一致）。
        scriptSrc: [
          "'self'",
          "'unsafe-inline'",
          "'unsafe-eval'",
          'https://cdn.staticfile.org',
          'https://cdn.jsdelivr.net',
          'https://unpkg.com',
          ...assetCsp,
        ],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', ...assetCsp],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:', ...assetCsp],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        // 允许 fetch 到 CDN 和 API；SystemJS 动态加载模块走 https
        connectSrc: [
          "'self'",
          'https://api.kedouai.com',
          'https://cdn.staticfile.org',
          'https://cdn.jsdelivr.net',
          'https://unpkg.com',
          ...assetCsp,
        ],
        mediaSrc: ["'self'", 'data:', 'blob:', 'https:'],
        // Worker 来源：未显式声明 worker-src 时浏览器回退到 script-src，
        // 而 script-src 不含 blob:/data:，会导致 new Worker(blob:...) 与
        // new Worker('data:application/javascript;base64,...')（Vite ?worker&inline 形态）被拒绝。
        // blob: 供前端大计算能力（OCR/PDF 等）使用；data: 供内联 Worker 形态使用。
        workerSrc: ["'self'", 'blob:', 'data:'],
      },
    },
    // CORP 放宽为 cross-origin：自建 /static/cdn/ 等资源可能被 http 页面（非 trustworthy origin）
    // 以"名义跨源"方式加载，若保持 same-origin 会被浏览器 ERR_BLOCKED_BY_RESPONSE.NotSameOrigin 拦截。
    // https 页面同源不受影响，此处仅避免 http 本地 dev 下相对路径静态资源被拦截。
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }));

  // CORS 配置
  app.enableCors({
    origin: corsOrigins === '*' ? true : corsOrigins.split(','),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  });

  // Gzip 压缩中间件 — 提升 JS/CSS/JSON 传输速度（通常压缩率 70%+）
  // SSE 流式响应跳过压缩，否则会破坏流式数据
  app.use(
    compression({
      level: 6,
      threshold: 256,
      filter: (req, res) => {
        if (req.headers['x-no-compression']) return false;
        // SSE 流不压缩
        const ct = (res.getHeader('Content-Type') as string) || '';
        if (ct.startsWith('text/event-stream')) return false;
        // 不压缩图片（已压缩过，浪费 CPU）
        if (/image\/(png|jpg|jpeg|gif|webp)/.test(ct)) return false;
        return compression.filter(req, res);
      },
    }),
  );

  // 静态资源强缓存中间件
  // 注意：仅对带 content hash 的 /assets/* 设强缓存（内容变了文件名就变）
  // index.html 不设强缓存，依赖 etag 做条件请求，保证部署后能拿到最新 JS/CSS 路径
  app.use((req: any, res: any, next: () => void) => {
    if (req.method !== 'GET') return next();
    const path: string = req.path;
    // Vite 打包的 assets 都是带 hash 的文件，强缓存 1 年（覆盖根级与前缀级）
    if (path.startsWith('/assets/') || /^\/(portal|admin|mcp-admin)\/assets\//.test(path)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
    next();
  });

  // 请求日志中间件 — 记录每个请求的方法、路径、状态码和耗时
  app.use((req: any, res: any, next: () => void) => {
    const start = Date.now();
    res.on('finish', () => {
      const duration = Date.now() - start;
      logger.log(`${req.method} ${req.path} → ${res.statusCode} (${duration}ms)`);
    });
    next();
  });

  // SPA 回退中间件 - 微前端模式：
  // / → shell（基座 index.html，注入模块清单）
  // /console/* → deploy-console（独立 SPA，不微前端化）
  // /admin/* /mcp-admin/* → 由基座路由处理（不再 gateway serve）
  // 模块 js/css 走 nginx /static/modules/，不经 gateway
  app.use(async (req: any, res: any, next: () => void) => {
    if (req.method !== 'GET') return next();
    const path: string = req.path;

    if (path.startsWith('/api') || path.startsWith('/docs') || path.startsWith('/swagger') || path.startsWith('/mini-scan') || path.startsWith('/health') || path.startsWith('/materials') || path.startsWith('/__version__') || path.startsWith('/__manifest__')) {
      return next();
    }

    // 基座静态资源 `/shell/*`：与 html 同源，优先按**版本目录**解析
    // （wb-issues rtqmct）。此前它走 ServeStatic 的固定目录 public/shell/，
    // 而 html 走版本目录 → 只投一处就会 404（新 html 引用新 hash，固定目录还是旧文件），
    // 只能靠「版本目录 + 固定路径两处同时更新」人工规避。
    // 解析不到（老部署无指针 / 文件缺失）→ 回落 ServeStatic，行为与改造前一致。
    if (path.startsWith('/shell/')) {
      try {
        const file = await indexHtmlService.resolveShellAssetPath(path, req);
        if (file) {
          // 带 content hash 的 assets 强缓存（与根级 /assets/ 同策略）；
          // version.json 等非 hash 文件不设，避免部署后读到旧值
          if (path.includes('/assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
          return res.sendFile(file);
        }
      } catch (e) {
        logger.warn(`解析基座资源失败(${path}): ${e.message}`);
      }
      return next();
    }

    // 其它带扩展名的静态资源走 ServeStatic
    if (extname(path)) {
      return next();
    }

    // 🔴 /console 不经 gateway：deploy-console 由 nginx 直连 :6200（剥掉 /console 前缀）
    //    依据：specs/iam-multi-system/design.md、docs/development/local-dev-guide.md §端口与入口。
    //    历史分支「读 PUBLIC_ROOT/console/index.html 当独立 SPA」已于 2026-12-07 移除：
    //    它只在 nginx 没配 console 分流时才被走到，且产物缺失时返回 HTTP 200 +
    //    "index.html not found for console" 的空壳，把「入口配错」伪装成正常响应。
    //    现在显式 404，让错配立刻可见。
    if (path === '/console' || path.startsWith('/console/')) {
      return res.status(404).json({
        code: 404,
        message: '/console 不经 gateway：deploy-console 由 nginx 直连 :6200（剥 /console 前缀）',
      });
    }

    // 根路径 → 基座 shell
    if (path === '/') {
      return sendIndex('shell', req, res);
    }

    // 其它路径（/login, /portal/*, /admin/*, /mcp-admin/* 等）→ 基座 shell 路由处理
    // 基座 router 会按 /:module/* 匹配并挂载对应微前端模块
    return sendIndex('shell', req, res);
  });

  // 全局异常过滤器 — 生产环境掩码内部错误信息
  app.useGlobalFilters(new AllExceptionsFilter());

  // 请求体大小限制：默认 100kb 太小，合同图片 OCR base64 几 MB 会被拦
  // 提升到 20mb 以容纳 OCR 拍照识别（base64 约原图 1.3x）
  app.use(json({ limit: '20mb' }));
  app.use(urlencoded({ limit: '20mb', extended: true }));

  // 统一响应格式 { code, data, message }
  app.useGlobalInterceptors(new TransformInterceptor());

  // 网关自身 Swagger 文档
  const swaggerConfig = new DocumentBuilder()
    .setTitle('Gateway API')
    .setDescription('API 网关 - 健康检查 & 路由代理')
    .setVersion('1.0')
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, document);

  await app.listen(port, host);
  logger.log(`Gateway is running on: http://${host === '0.0.0.0' ? '0.0.0.0' : 'localhost'}:${port}`);
  logger.log(`Swagger docs: http://localhost:${port}/docs`);
  logger.log(`全部服务文档: http://localhost:${port}/swagger`);
  if (publicUrl) {
    logger.log(`Public access: ${publicUrl}`);
  }
}

bootstrap();
