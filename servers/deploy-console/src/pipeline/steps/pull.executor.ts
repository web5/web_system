import { Injectable, Logger } from '@nestjs/common';
import { ReleaseGitService } from '../../git/release-git.service';
import { CommandService } from '../../shell/command.service';
import {
  ANCESTOR_GUARD_OVERRIDE_ENV,
  AncestorGuardOutcome,
  decideAncestorGuard,
} from '../../git/ancestor-guard';
import {
  ANCESTOR_GUARD_HEAD_REF,
  commandServiceGitRunner,
  resolveAncestorVerdict,
} from '../../git/ancestor-guard.git';
import { parseReleaseRef } from '../release-paths';
import { StepContext } from './step.types';

/**
 * 共享 workspace 包预构建**不再由平台兜底**（2026-10-27 拍板 Q2：完全移除）：
 * 预构建改为画布上的普通脚本节点（key=prebuild，脚本是自包含多行 bash——`prebuildScriptBody`，
 * 全量扫 packages/* 做 isStale 判定重建，Q1=A 纯 bash 形态；需要的流水线自行添加）。
 * ⚠️ 切勿恢复硬编码包清单（原 PREBUILD_SHARED_PACKAGES）——
 * 2026-10-26 故障根因即清单漏 @kedouai/agent-core；要跑就走统一预构建 bash 逻辑（画布 prebuild 节点）。
 */

/**
 * pull 内置步骤执行体（category=code）——「拉码」的回退实现。
 *
 * 职责边界（重要）：
 * - **只负责把代码拉到目标 commit**（fetch/checkout/reset/clean，含 .git 校验）；
 * - 版本身份（`gitCommit` / `versionTag`）由平台统一回填（`PipelineService.resolveGitIdentity`），
 *   因为 v5 下该阶段可能改由 DB 锁定脚本执行（`nodeKey='git'`），两条路径必须同源；
 * - 依赖同步在 `afterSync()`：脚本驱动时引擎会显式调用它。
 */
@Injectable()
export class PullExecutor {
  private readonly logger = new Logger(PullExecutor.name);

  constructor(
    private readonly git: ReleaseGitService,
    private readonly command: CommandService,
  ) {}

  async run(ctx: StepContext): Promise<void> {
    const p = ctx.pipeline;
    await ctx.enterStage(`拉取代码: ${p.gitBranch}@${p.versionTag || '最新'}`);

    // 目标 commit 可能是完整引用（`default/<commit>`），取末段交给 git；无 commit 时同步分支最新
    this.git.syncToBranch(p.gitBranch!, parseReleaseRef(p.versionTag || '').version || undefined);

    await this.afterSync(ctx);
    await ctx.save();
  }

  /**
   * 发布前祖先校验（ANCESTOR-GUARD）——**唯一埋点**，必须是「代码已在盘上」之后的第一件事。
   *
   * 为什么埋在这里（`afterSync` 顶部）而不是 `run()` 里 `syncToBranch` 之后：
   * git 阶段有三条路径会「把代码拉到目标 commit」，其中**两条不走 `run()`**——
   * v5 节点与 orchestration 任务用 DB 锁定脚本拉码，引擎只回调 `builtinSteps.pull.afterRun`
   * （= 本类的 `afterSync`，见 `step-registry.ts:64`）。埋点在 `afterSync` 顶部，
   * 三条路径全部覆盖；埋点在 `run()` 里则脚本路径**完全没有闸门**（prod 硬拦形同虚设）。
   * 相对顺序不变：仍在 `syncToBranch`/脚本拉码之后、依赖安装与构建之前。
   *
   * 判定用**发布时点**的 `origin/master`（发布目录 `syncToBranch` 已 `fetch --all --prune`），
   * 不做任何事后回查（历史改写过 ⇒ 回查会误伤几十条当时正常的发布）。
   *
   * @throws BadRequestException（prod / dev 命中非祖先或不可判，且未开覆写开关）
   */
  guardAncestor(ctx: StepContext): void {
    const p = ctx.pipeline;
    // 目标引用：显式 commit（完整引用取末段）优先；未指定 = 分支最新 = 同步后的 HEAD
    const commitRef = parseReleaseRef(p.versionTag || '').version || ANCESTOR_GUARD_HEAD_REF;

    // 反射真的 git：在**发布目录**里跑，基准 ref 才是本次 fetch 到的那份
    const git = commandServiceGitRunner(this.command, this.git.workspace());
    const verdict = resolveAncestorVerdict(git, commitRef);

    let outcome: AncestorGuardOutcome;
    try {
      outcome = decideAncestorGuard({
        ...verdict,
        env: p.env,
        branch: p.gitBranch || '',
        overrideValue: process.env[ANCESTOR_GUARD_OVERRIDE_ENV] ?? '',
      });
    } catch (e) {
      // 命中 block：把**原文**落进流水线日志再原样冒泡（引擎 catch 会把它写进 p.error 并置 failed）。
      // 🔴 文案一个字都不许改（`BLOCK[ANCESTOR-GUARD]` + sha/branch/origin\/master/env 四字段是排障入口）
      const msg = (e as Error).message;
      ctx.log(msg);
      this.logger.error(msg);
      throw e;
    }

    // 结论一律进流水线日志（`pass` 也留一行 INFO，证明守卫跑过而不是被跳过）
    ctx.log(outcome.log);
    if (outcome.level === 'warn') this.logger.warn(outcome.log);
  }

  /**
   * 拉码之后的平台侧收尾：**发布前祖先校验** + 依赖同步。
   *
   * 单独暴露的原因：git 阶段可能由 **DB 锁定脚本**驱动（脚本只负责"把代码拉到位"），
   * 此时依赖安装仍必须由平台执行。
   *
   * ⚠️ 顺序是语义：`guardAncestor` 必须在依赖安装/构建**之前**——被拦下的发布不该先花
   * 几十秒装依赖。它同时也是三条拉码路径（内置 run / v5 脚本节点 / orchestration 任务）
   * 的唯一汇合点，详见 {@link guardAncestor} 的注释。
   */
  async afterSync(ctx: StepContext): Promise<void> {
    // ① 发布前祖先校验（prod/dev 硬拦、staging warn；命中即抛，不往下装依赖）
    this.guardAncestor(ctx);

    // ② 依赖同步：pnpm-lock.yaml 变化才重装（避免每次全量 install；失败不阻断）
    try {
      if (this.git.syncDependencies() === 'installed') {
        ctx.log('依赖安装完成');
      }
    } catch (e) {
      // ⚠️ 依赖同步失败是后续构建失败的高频根因（2026-09-21 portal 实测）：
      // workspace 包（@web-system/*）的 node_modules 链接缺失 → vite resolve 失败，
      // 表象是「Rollup failed to resolve import "@web-system/ui/tokens.css"」这类误导性报错。
      // 失败不阻断（历史兼容），但日志必须醒目指向根因。
      ctx.log(
        `[warn] 依赖同步失败: ${(e as Error).message} —— workspace 包链接可能缺失，` +
          `后续模块构建大概率报 resolve 失败；请在发布目录手工 pnpm install 后重试`,
      );
      this.logger.warn(`依赖同步失败（${ctx.pipeline.moduleKey}）: ${(e as Error).message}`);
    }
  }
}
