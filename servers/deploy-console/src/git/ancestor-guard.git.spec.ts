import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CommandService } from '../shell/command.service';
import { ConfigService } from '@nestjs/config';
import {
  ANCESTOR_GUARD_BASE_REF,
  AncestorGuardVerdictResult,
} from './ancestor-guard';
import { commandServiceGitRunner, resolveAncestorVerdict } from './ancestor-guard.git';

/**
 * 祖先校验的**执行层**（真的去跑 git）——一条端到端用例必须跑真实 git。
 *
 * ## 为什么这层必须有独立测试
 *
 * 判定完全依赖 `git merge-base --is-ancestor` 的**退出码**，这是全链路最容易写反的地方：
 * - `rc=0` → 是祖先（放行）
 * - `rc=1` → **不是**祖先（未合入）
 * - `rc=128` → 本地没有这个对象（不可判 UNKNOWN_SHA，**不是**「未合入」）
 *
 * 用 stdout/stderr 判、或把非 0 一律当「未合入」，都会让「sha 不存在」被误读成「分支没合」。
 * 故这里既断言 verdict，也**把 rc 语义本身钉死**（直接断言原始退出码）。
 *
 * ⚠️ 所有用例都在 `mkdtemp` 出来的临时仓库里跑，绝不碰任何真实仓库；用完即删。
 */
describe('祖先校验执行层（真实 git）', () => {
  let repo: string;
  let base: string; // origin/master 指向的祖先提交
  let side: string; // 功能分支上的非祖先提交
  let git: (args: string[]) => { code: number; stdout: string; stderr: string };

  /** 临时仓库内跑 setup 命令（不走被测代码） */
  function sh(cmd: string): string {
    return execSync(cmd, {
      cwd: repo,
      encoding: 'utf-8',
      // 关掉 gpg 签名/钩子，避免宿主全局配置（commit.gpgsign 等）导致 setup 失败
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    }).trim();
  }

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ancestor-guard-'));
    sh('git init -q');
    sh('git symbolic-ref HEAD refs/heads/master'); // 不依赖 init 默认分支名
    sh('git config user.email t@example.com');
    sh('git config user.name t');
    sh('git config commit.gpgsign false');
    sh('git commit -q --allow-empty -m base');
    base = sh('git rev-parse HEAD');

    // 功能分支上再造一个提交（不在 master 祖先链上）
    sh('git checkout -q -b feature/x');
    sh('git commit -q --allow-empty -m side');
    side = sh('git rev-parse HEAD');
    sh('git checkout -q master');

    // 造远端 ref：`syncToBranch` 已 fetch 过，发布时点的基准就是这个 ref
    sh(`git update-ref refs/remotes/origin/master ${base}`);

    // 被测层：与生产同一条路径（CommandService.execCode → 参数拼装 → git）
    const command = new CommandService({
      get: () => undefined,
    } as unknown as ConfigService);
    git = commandServiceGitRunner(command, repo);
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  describe('rc 语义（最容易写反的地方，直接钉原始退出码）', () => {
    it('祖先提交 rc=0；非祖先提交 rc=1；不存在的 sha rc=128（三者必须互不混淆）', () => {
      expect(git(['merge-base', '--is-ancestor', base, ANCESTOR_GUARD_BASE_REF]).code).toBe(0);
      expect(git(['merge-base', '--is-ancestor', side, ANCESTOR_GUARD_BASE_REF]).code).toBe(1);

      const bogus = git(['merge-base', '--is-ancestor', 'deadbeefdeadbeefdeadbeef', ANCESTOR_GUARD_BASE_REF]);
      // 128 = 「本地没有这个对象」⇒ 判不了，不是「没合入」
      expect(bogus.code).toBe(128);
      // 反证：128 的成因确实在 stderr 里是「对象不存在」，而不是「不是祖先」
      expect(bogus.stderr.toLowerCase()).toMatch(/not a valid|unknown revision|bad|object/);
    });
  });

  describe('resolveAncestorVerdict', () => {
    it('祖先提交 → ancestor，且把短 sha 解析成完整 sha、基准解析成完整 sha', () => {
      const r: AncestorGuardVerdictResult = resolveAncestorVerdict(git, base.slice(0, 7));
      expect(r.verdict).toBe('ancestor');
      expect(r.sha).toBe(base); // 解析成完整 sha
      expect(r.baseSha).toBe(base); // origin/master 的 sha
      expect(r.detail).toContain('退出码 0');
    });

    it('非祖先提交 → not-ancestor（rc=1，绝不能判成 unknown）', () => {
      const r = resolveAncestorVerdict(git, side);
      expect(r.verdict).toBe('not-ancestor');
      expect(r.sha).toBe(side);
      expect(r.baseSha).toBe(base);
      expect(r.detail).toContain('退出码 1');
    });

    it('不存在的 sha → unknown（rc=128 不得混进 not-ancestor），sha 保留原始输入', () => {
      const r = resolveAncestorVerdict(git, 'deadbeefdeadbeefdeadbeef');
      expect(r.verdict).toBe('unknown');
      expect(r.verdict).not.toBe('not-ancestor'); // 写反防回退
      expect(r.sha).toBe('deadbeefdeadbeefdeadbeef'); // 解析失败 → 保留原始输入
      expect(r.detail).toContain('128');
    });

    it('commit 引用非法（含 shell 元字符/分支名）→ unknown，**不执行任何 git**', () => {
      const calls: string[][] = [];
      const spy = (args: string[]) => {
        calls.push(args);
        return { code: 0, stdout: '', stderr: '' };
      };
      const r = resolveAncestorVerdict(spy, 'master; rm -rf /');
      expect(r.verdict).toBe('unknown');
      expect(r.sha).toBe('master; rm -rf /');
      expect(calls).toHaveLength(0);
    });

    it('基准 ref 解析不出来（无 origin/master）→ unknown，且 detail 指向基准而不是目标 commit', () => {
      sh('git update-ref -d refs/remotes/origin/master');
      const r = resolveAncestorVerdict(git, base);
      expect(r.verdict).toBe('unknown');
      expect(r.baseSha).toBe('<unresolved>');
      expect(r.detail).toContain(ANCESTOR_GUARD_BASE_REF);
    });

    it('判定基准可由参数覆盖（默认 origin/master，可换成本地分支）', () => {
      expect(resolveAncestorVerdict(git, base, 'master').verdict).toBe('ancestor');
      expect(resolveAncestorVerdict(git, side, 'master').verdict).toBe('not-ancestor');
    });
  });
});
