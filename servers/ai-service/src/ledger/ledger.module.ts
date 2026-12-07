import { Module } from '@nestjs/common';
import { LedgerController } from './ledger.controller';
import { LedgerService } from './ledger.service';

/**
 * 记账 M0 模块（`78` §2.2 文件面）
 *
 * - 无 `TypeOrmModule.forFeature`：M0 **不落库**（`11` §6 / `78` §2.5：normalize 纯计算）。
 * - 无 `HttpModule`：本模块不调 LLM / 不调 ASR，`agentJson` 由端侧给。
 * - `AuthGuard` 在 controller 上按类挂载；它依赖的 `ConfigService` / `Reflector` 为全局可用，
 *   故本模块无需额外 imports（与 `AsrModule` 同构）。
 */
@Module({
  controllers: [LedgerController],
  providers: [LedgerService],
  exports: [LedgerService],
})
export class LedgerModule {}
