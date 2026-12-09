import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ValidationPipe, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { UnifiedExceptionFilter } from './common/filters/unified-exception.filter';
import * as path from 'path';
import {
  missingRequiredServiceUrls,
  serviceUrlFailFastHint,
  STORAGE_DIRS,
} from '@web-system/shared';
import type { ResolvedStorageDirs } from '@web-system/shared';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // 上行 body 上限（`324` D-3）：Nest 内建 json parser 默认 100kb，ASR 音频 base64（~7MB）与
  // bianbian 原画 base64 data URL 会在**解析层**直接 413（连 controller 都进不去，鉴权也轮不到）。
  // 🔴 必须早于 `app.listen()` —— 内建 parser 在 `listen()` → `init()` 时才注册，这里先挂就先生效
  //    （body-parser 有 `req._body` 短路，内建那个不会二次 413）。
  // 🔴 用 `NestExpressApplication` 官方 API，**不 import body-parser、不动 package.json**。
  //    上界与网关（`gateway/src/main.ts` 的 `json({limit:'20mb'})`）一致；业务闸门仍是
  //    `asr.service.ts` 的 5MB（只把"解析层拒绝"与"业务层拒绝"解耦，不放宽业务口径）。
  // 不加 urlencoded：本服务无 `application/x-www-form-urlencoded` 路由（表单类上行走 multipart，
  // 由 multer/FileInterceptor 处理，不经 json/urlencoded parser）。
  app.useBodyParser('json', { limit: '20mb' });

  const configService = app.get(ConfigService);
  // 生产环境必需服务地址 fail-fast（specs/backend-consolidation §2.3 B4）：
  // dev/prod 的地址口径与本地不同（AUTH_SERVICE_URL：dev/prod=6001、本机=6101），
  // 静默走默认值会连错机器 —— 生产必须显式配，缺了直接拒绝启动。
  const missingServiceUrls = missingRequiredServiceUrls((key) => configService.get<string>(key));
  if (missingServiceUrls.length) {
    new Logger('Bootstrap').error(serviceUrlFailFastHint(missingServiceUrls));
    process.exit(1);
  }

  // 全局验证管道
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  // 全局异常过滤器：统一响应格式 { code, message, data }
  app.useGlobalFilters(new UnifiedExceptionFilter());

  // CORS — 从环境变量读取，禁止硬编码 *
  const corsOrigins = configService.get('CORS_ORIGINS', '');
  app.enableCors({
    origin: corsOrigins || false,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true,
  });

  // 静态资源服务 — AI 生成的图片通过 /uploads/ 访问
  // 上传根目录 = 启动期按形态解析出的进程常量（cluster 取系统配置表 storage.upload_dir；
  // standalone 取 env/默认）。StorageDirsModule 解析不了就 process.exit(1)，
  // 这里拿到的一定是已通过可写性自检的目录。
  const uploadDir = app.get<ResolvedStorageDirs>(STORAGE_DIRS).uploadDir;
  app.useStaticAssets(uploadDir, {
    prefix: '/uploads',
  });

  // Swagger 文档
  const config = new DocumentBuilder()
    .setTitle('AI Service API')
    .setDescription('AI 对话服务 - 聊天 & 对话管理')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api-docs', app, document);

  const port = process.env.PORT || 6003;
  await app.listen(port);
  const logger = new Logger('AIService');
  logger.log(`AI Service is running on: http://localhost:${port}`);
  logger.log(`Swagger docs: http://localhost:${port}/api-docs`);
}
bootstrap();
