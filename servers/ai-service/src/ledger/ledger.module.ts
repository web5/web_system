import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { LedgerController } from './ledger.controller';
import { LedgerService } from './ledger.service';
import { LedgerEntry } from './entities/ledger-entry.entity';

/**
 * 记账 M0 模块（`78` §2.2 文件面）
 *
 * - `TypeOrmModule.forFeature([LedgerEntry])`（S3 新增）：给 `LedgerService.create/list/summary`
 *   注入 repository；`normalize` 主流程仍不落库（V5 不回退）。`app.module.ts` 全局 entity glob
 *   会自动加载 `LedgerEntry`，本模块只声明 forFeature，零改全局配置。
 * - 无 `HttpModule`：本模块不调 LLM / 不调 ASR，`agentJson` 由端侧给。
 * - `AuthGuard` 在 controller 上按类挂载；它依赖的 `ConfigService` / `Reflector` 为全局可用，
 *   故除 forFeature 外无需额外 imports（与 `AsrModule` 同构）。
 */
@Module({
  imports: [TypeOrmModule.forFeature([LedgerEntry])],
  controllers: [LedgerController],
  providers: [LedgerService],
  exports: [LedgerService],
})
export class LedgerModule {}
