import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PullExecutor } from './pull.executor';
import { ReleaseGitService } from '../../git/release-git.service';
import { CommandService } from '../../shell/command.service';
import { ANCESTOR_GUARD_OVERRIDE_ENV } from '../../git/ancestor-guard';
import { StepContext } from './step.types';

/**
 * pull 拉码后的平台收尾（Q2，2026-10-27 拍板：预构建兜底**完全移除**）——必须保证：
 *   1) afterSync 只做依赖同步（pnpm-lock 指纹变化才 install）；
 *   2) **不调**任何预构建逻辑（含仓内已删的 prebuild-workspace-deps.mjs）、
 *      **不再输出**预构建相关日志
 *      （预构建已是画布上的普通脚本节点 key=prebuild，脚本为自包含 bash，需要的流水线自行添加）；
 *   3) 依赖安装失败不阻断流水线，仅醒目 warn。
 * ⚠️ 防回退：也不许恢复旧 PREBUILD_SHARED_PACKAGES 硬编码清单（2026-10-26 #270 根因）。
 */
describe('PullExecutor（pull 步骤内置逻辑）', () => {
  let executor: PullExecutor;
  let git: { syncToBranch: jest.Mock; syncDependencies: jest.Mock; workspace: jest.Mock };
  let cmd: { pnpmBin: jest.Mock; exec: jest.Mock };

  beforeEach(async () => {
    git = {
      syncToBranch: jest.fn().mockReturnValue('abc1234'),
      syncDependencies: jest.fn().mockReturnValue('unchanged'),
      workspace: jest.fn().mockReturnValue('/tmp/ws'),
    };
    cmd = {
      pnpmBin: jest.fn().mockReturnValue('pnpm'),
      exec: jest.fn(),
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        PullExecutor,
        { provide: ReleaseGitService, useValue: git },
        { provide: CommandService, useValue: cmd },
      ],
    }).compile();
    executor = moduleRef.get(PullExecutor);
  });

  function makeCtx() {
    const logs: string[] = [];
    const p: any = {
      gitBranch: 'master',
      versionTag: 'prev',
      logs: [],
    };
    const ctx: StepContext = {
      pipeline: p,
      uploadTarget: 'local',
      enterStage: jest.fn(async () => undefined),
      log: (line: string) => logs.push(line),
      save: jest.fn(async () => undefined),
      sleep: jest.fn(async () => undefined),
      assertNotCancelled: jest.fn(() => undefined),
    };
    return { ctx, logs, p };
  }

  /**
   * 拉码守卫只允许跑**只读**的 `git rev-parse` / `git merge-base`。
   * 比「exec 一次都不许调」更精确：守卫本身要跑 git，但绝不许借机写仓库或跑 prebuild。
   */
  function expectOnlyReadOnlyGitCalls(target: { exec: jest.Mock }) {
    expect(target.exec.mock.calls.length).toBeGreaterThan(0);
    for (const [command] of target.exec.mock.calls) {
      expect(String(command)).toMatch(/^git '(rev-parse|merge-base)'/);
    }
  }

  it('拉取代码后不再调预构建脚本、不再输出预构建日志（Q2 兜底完全移除）', async () => {
    const { ctx, logs } = makeCtx();
    await executor.run(ctx);

    expect(git.syncToBranch).toHaveBeenCalledWith('master', 'prev');
    expect(git.syncDependencies).toHaveBeenCalled();
    // 不再调任何预构建（预构建改画布普通脚本节点，平台不代跑；仓内 .mjs 已删）
    expect(cmd.exec).not.toHaveBeenCalledWith(
      expect.stringContaining('prebuild'),
      expect.anything(),
    );
    // 唯一允许的 exec 是祖先校验的只读 git（ANCESTOR-GUARD），不允许别的
    expectOnlyReadOnlyGitCalls(cmd);
    // 不再出现预构建相关日志（含「兜底」「workspace 预构建」字样）
    expect(logs.some((l) => l.includes('预构建'))).toBe(false);
    expect(logs.some((l) => l.includes('prebuild'))).toBe(false);
  });

  it('afterSync 可独立调用：git 阶段由 DB 锁定脚本执行时，收尾祖先校验 + 依赖同步、不碰预构建', async () => {
    const { ctx, logs } = makeCtx();
    await executor.afterSync(ctx);
    expect(git.syncDependencies).toHaveBeenCalled();
    expect(cmd.exec).not.toHaveBeenCalledWith(
      expect.stringContaining('prebuild'),
      expect.anything(),
    );
    expectOnlyReadOnlyGitCalls(cmd);
    expect(logs.some((l) => l.includes('预构建'))).toBe(false);
  });

  it('只负责拉码：版本身份回填由平台统一做（避免与 DB 脚本路径两套逻辑）', async () => {
    git.syncToBranch.mockReturnValue('deadbeef');
    const { ctx } = makeCtx();
    await executor.run(ctx);
    expect(git.syncToBranch).toHaveBeenCalledWith('master', 'prev');
    // 版本身份是发布语义真相源 → 收口在 PipelineService.resolveGitIdentity
    expect((ctx.pipeline as any).gitCommit).toBeUndefined();
    expect((ctx.pipeline as any).versionTag).toBe('prev');
  });

  it('目标 commit 是完整引用（default/<commit>）时只把末段交给 git', async () => {
    const { ctx } = makeCtx();
    (ctx.pipeline as any).versionTag = 'default/abc1234';
    await executor.run(ctx);
    expect(git.syncToBranch).toHaveBeenCalledWith('master', 'abc1234');
  });

  it('pnpm install 失败也不阻断：仅记 warn，且不再继续预构建', async () => {
    git.syncDependencies.mockImplementation(() => {
      throw new Error('pnpm install EAGAIN');
    });
    const { ctx, logs } = makeCtx();
    await expect(executor.run(ctx)).resolves.toBeUndefined();
    expect(logs.some((l) => l.includes('[warn] 依赖同步失败'))).toBe(true);
    // 预构建已移除：install 失败后不再有任何预构建调用/日志（先祖先校验，命令仍是只读 git）
    expectOnlyReadOnlyGitCalls(cmd);
    expect(logs.some((l) => l.includes('预构建'))).toBe(false);
  });

  /**
   * ANCESTOR-GUARD 接线（发布前祖先校验）。
   *
   * 这一组钉的是**调用点**而非判定逻辑（判定语义见 git/ancestor-guard*.spec.ts）：
   *   1) 必须排在「把代码拉到目标 commit」之后（判的基准是发布时点 fetch 到的 origin/master）；
   *   2) 必须早于依赖安装/构建（拦住就别再往下走）；
   *   3) 脚本驱动 git 阶段（引擎只调 afterSync）也必须过这道闸 —— 否则 prod 硬拦形同虚设；
   *   4) 拦截文案四字段（sha / branch / origin/master / env）不许被调用点改写。
   */
  describe('ANCESTOR-GUARD 接线（发布前祖先校验）', () => {
    const SHA = 'fullsha1234';
    const BASE = 'basemastersha';

    /** 让 CommandService.exec 扮演真实 git：rev-parse 返回 sha，merge-base 按退出码抛错 */
    function routeGit(opts: { missingTarget?: boolean; rc?: number; baseMissing?: boolean } = {}) {
      const rc = opts.rc ?? 0;
      cmd.exec.mockImplementation((command: string) => {
        if (command.includes('rev-parse') && command.includes('origin/master')) {
          if (opts.baseMissing) {
            throw Object.assign(new Error('fatal: unknown revision'), {
              status: 128,
              stdout: '',
              stderr: 'fatal: unknown revision',
            });
          }
          return `${BASE}\n`;
        }
        if (command.includes('rev-parse')) {
          if (opts.missingTarget) {
            throw Object.assign(new Error('fatal: Not a valid object name'), {
              status: 128,
              stdout: '',
              stderr: 'fatal: Not a valid object name',
            });
          }
          return `${SHA}\n`;
        }
        if (command.includes('merge-base')) {
          if (rc !== 0) throw Object.assign(new Error('exit'), { status: rc, stdout: '', stderr: '' });
          return '';
        }
        return '';
      });
    }

    /** 跑一次并取回抛出的错误文案（不抛则返回空串） */
    async function runAndCapture(ctx: StepContext): Promise<string> {
      try {
        await executor.run(ctx);
        return '';
      } catch (e) {
        return (e as Error).message;
      }
    }

    it('ancestor + prod：放行，并落一行 INFO[ANCESTOR-GUARD] 证明守卫真的跑过', async () => {
      const { ctx, logs } = makeCtx();
      (ctx.pipeline as any).env = 'prod';
      routeGit({ rc: 0 });

      await expect(executor.run(ctx)).resolves.toBeUndefined();
      expect(logs.some((l) => l.startsWith('INFO[ANCESTOR-GUARD]'))).toBe(true);
      expect(git.syncDependencies).toHaveBeenCalled();
    });

    it('not-ancestor + prod：硬拦（BadRequestException），且不再往下做依赖安装', async () => {
      const { ctx } = makeCtx();
      (ctx.pipeline as any).env = 'prod';
      routeGit({ rc: 1 });

      await expect(executor.run(ctx)).rejects.toThrow(BadRequestException);
      expect(git.syncDependencies).not.toHaveBeenCalled(); // 拦住就别再 install/构建
    });

    it('拦截文案保留 BLOCK 前缀与 sha/branch/origin/master/env 四字段（调用点不许改写）', async () => {
      const { ctx } = makeCtx();
      (ctx.pipeline as any).env = 'prod';
      routeGit({ rc: 1 });

      const msg = await runAndCapture(ctx);
      expect(msg.startsWith('BLOCK[ANCESTOR-GUARD]')).toBe(true);
      expect(msg).toContain('NOT-ANCESTOR');
      expect(msg).toContain(`sha=${SHA}`);
      expect(msg).toContain('branch=master');
      expect(msg).toContain(`origin/master=${BASE}`);
      expect(msg).toContain('env=prod');
    });

    it('not-ancestor + dev：2026-12-01 拍板后与 prod 同口径硬拦，且不进入依赖安装', async () => {
      const { ctx } = makeCtx();
      (ctx.pipeline as any).env = 'dev';
      routeGit({ rc: 1 });

      await expect(executor.run(ctx)).rejects.toThrow(BadRequestException);
      expect(git.syncDependencies).not.toHaveBeenCalled();
    });

    it('not-ancestor + staging：未拍板环境只 warn 放行，warn 级日志落流水线，流程继续', async () => {
      const { ctx, logs } = makeCtx();
      (ctx.pipeline as any).env = 'staging';
      routeGit({ rc: 1 });

      await expect(executor.run(ctx)).resolves.toBeUndefined();
      expect(logs.some((l) => l.startsWith('WARN[ANCESTOR-GUARD]'))).toBe(true);
      expect(git.syncDependencies).toHaveBeenCalled();
    });

    it('unknown + dev：判不了也不放行（dev 同口径硬拦）', async () => {
      const { ctx } = makeCtx();
      (ctx.pipeline as any).env = 'dev';
      routeGit({ missingTarget: true });

      const msg = await runAndCapture(ctx);
      expect(msg.startsWith('BLOCK[ANCESTOR-GUARD]')).toBe(true);
      expect(msg).toContain('UNKNOWN_SHA');
      expect(git.syncDependencies).not.toHaveBeenCalled();
    });

    it('rc=128（本地无此对象）→ prod 同样拦，但文案是 UNKNOWN_SHA 而不是 NOT-ANCESTOR', async () => {
      const { ctx } = makeCtx();
      (ctx.pipeline as any).env = 'prod';
      routeGit({ missingTarget: true });

      const msg = await runAndCapture(ctx);
      expect(msg).toContain('UNKNOWN_SHA');
      expect(msg).not.toContain('NOT-ANCESTOR'); // 128 不是「没合入」
      expect(msg).toContain('128');
    });

    it('覆写开关 HEAD_GUARD_ALLOW_UNMERGED=1：prod 也放行，但必须留痕 OVERRIDE', async () => {
      const { ctx, logs } = makeCtx();
      (ctx.pipeline as any).env = 'prod';
      routeGit({ rc: 1 });
      process.env[ANCESTOR_GUARD_OVERRIDE_ENV] = '1';
      try {
        await expect(executor.run(ctx)).resolves.toBeUndefined();
      } finally {
        delete process.env[ANCESTOR_GUARD_OVERRIDE_ENV];
      }
      expect(logs.some((l) => l.startsWith('OVERRIDE[ANCESTOR-GUARD]'))).toBe(true);
    });

    it('脚本驱动 git 阶段（引擎只调 afterSync）同样过闸：prod 未合入照样硬拦', async () => {
      const { ctx } = makeCtx();
      (ctx.pipeline as any).env = 'prod';
      routeGit({ rc: 1 });

      await expect(executor.afterSync(ctx)).rejects.toThrow(BadRequestException);
      expect(git.syncDependencies).not.toHaveBeenCalled();
    });

    it('顺序：先 syncToBranch 把代码拉到目标 commit，再 rev-parse，最后 merge-base --is-ancestor', async () => {
      const { ctx } = makeCtx();
      (ctx.pipeline as any).env = 'prod';
      const order: string[] = [];
      git.syncToBranch.mockImplementation(() => {
        order.push('sync');
        return 'abc1234';
      });
      cmd.exec.mockImplementation((command: string) => {
        if (command.includes('rev-parse')) {
          order.push('rev-parse');
          return `${SHA}\n`;
        }
        if (command.includes('merge-base')) {
          order.push('is-ancestor');
          return '';
        }
        return '';
      });

      await executor.run(ctx);
      expect(order[0]).toBe('sync');
      expect(order).toEqual(['sync', 'rev-parse', 'rev-parse', 'is-ancestor']);
    });

    it('判定基准是 origin/master（发布目录 fetch --all 之后的那份），不是本地分支', async () => {
      const { ctx } = makeCtx();
      (ctx.pipeline as any).env = 'prod';
      routeGit({ rc: 0 });

      await executor.run(ctx);
      const commands = cmd.exec.mock.calls.map(([c]) => String(c));
      expect(commands.some((c) => c.includes('origin/master'))).toBe(true);
      const mergeBase = commands.find((c) => c.includes('merge-base'))!;
      expect(mergeBase).toContain('origin/master'); // 判定基准是远端主干，不是本地分支
    });
  });
});
