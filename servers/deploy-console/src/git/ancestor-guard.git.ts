import {
  ANCESTOR_GUARD_BASE_REF,
  AncestorGuardVerdictResult,
} from './ancestor-guard';
import { CommandService } from '../shell/command.service';

/**
 * 祖先校验的**执行层**——真的去跑 git，把「退出码」翻译成判定结论。
 *
 * ## 为什么策略层之外还要单独一层
 *
 * `ancestor-guard.ts` 只管「拿到结论后怎么处置」（prod/dev 拦、staging warn、覆写开关），
 * 是纯函数、可离线判。但它**判不出**「这个 sha 到底是不是 origin/master 的祖先」——
 * 那件事只有 `git merge-base --is-ancestor` 的**退出码**知道。
 *
 * 把「跑 git」单独拆出来还有一个直接好处：`git` 调用可注入（{@link GitRunner}），
 * 于是「rc=0/1/128 三态」既能在真实临时仓库里端到端验（ancestor-guard.git.spec.ts），
 * 也能在接线测试里用替身精确复现，不必为每种退出码准备一个真仓库。
 *
 * ## 关键语义（全链路最容易写反的地方）
 *
 * - `rc=0` → `ancestor`（是祖先，放行）
 * - `rc=1` → `not-ancestor`（**不是**祖先 ⇒ 未合入）
 * - 其它（含 `rc=128`）→ `unknown`（**判不了**：本地没有这个对象 / 基准 ref 不存在）
 *
 * 🔴 `128` 绝不能并进「未合入」：处置可以一样（prod 都拦），但文案必须可区分，
 * 否则排障时会把「sha 不存在」误读成「分支没合」。
 *
 * ## 安全
 *
 * `commitId` 来自接口入参（`SubmitPipelineDto.commitId`），最终会拼进 `sh -c` 执行的
 * 命令行。这里做两道：
 * 1. **白名单校验**（{@link isSafeGitRef}）——不合法直接判 `unknown`，**一条 git 都不跑**；
 * 2. 每个参数单独 shell 单引号转义（{@link shQuote}）。
 */

/** 一次 git 调用的结果（**退出码是判定依据**，不是 stdout） */
export interface GitRunResult {
  /** 进程退出码；`-1` 表示没能拿到退出码（非正常退出，按「判不了」处理） */
  code: number;
  stdout: string;
  stderr: string;
}

/** git 调用器（真实实现见 {@link commandServiceGitRunner}；测试可注入替身） */
export type GitRunner = (args: string[]) => GitRunResult;

/** 基准 ref 解析失败时的占位值（进日志文案，便于一眼分辨「基准没了」而不是「没合入」） */
export const ANCESTOR_GUARD_UNRESOLVED = '<unresolved>';

/**
 * 未指定 commit 时的目标引用：**同步之后的 HEAD**。
 *
 * 不用「分支名」：分支名指向的是本地 ref，HEAD 才是**真正落在盘上、马上要发出去**的
 * 那个提交（`syncToBranch` 内部会 `git reset --hard <commit>`）。
 */
export const ANCESTOR_GUARD_HEAD_REF = 'HEAD';

/**
 * git 引用白名单：只允许 sha / 分支名 / tag 会用到的字符。
 *
 * 拒绝空白与全部 shell 元字符（`;` `$` `` ` `` `&` `|` `>` `<` 引号 括号 反斜杠），
 * 也拒绝以 `-` 开头（否则会被 git 当成选项，如 `--upload-pack=...`）。
 */
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/-]+$/;

/** 引用是否可安全交给 git（不合法则一条命令都不跑） */
export function isSafeGitRef(ref: string | null | undefined): boolean {
  const v = (ref ?? '').trim();
  if (!v || v.length > 128) return false;
  if (v.startsWith('-')) return false;
  return SAFE_GIT_REF_RE.test(v);
}

/** POSIX 单引号转义（`command.exec` 走 `sh -c`，参数必须逐个转义） */
export function shQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * 把 {@link CommandService} 包成 {@link GitRunner}。
 *
 * `command.exec` 是 `execSync`：非 0 退出**靠抛错**反馈，退出码在 `error.status` 上
 * （`stderr` / `stdout` 也在 error 上）。这里把「抛错」翻译回「退出码」，
 * 判定层才能按 code 分支，而不是靠抓异常文案。
 *
 * @param cwd 发布目录（`ReleaseGitService.workspace()`）——必须在**本次发布**的目录里跑，
 *            基准 ref 才是发布时点 `fetch --all --prune` 拿到的那份
 */
export function commandServiceGitRunner(command: CommandService, cwd: string): GitRunner {
  return (args) => {
    const cmd = ['git', ...args.map(shQuote)].join(' ');
    try {
      const stdout = command.exec(cmd, cwd);
      return { code: 0, stdout: String(stdout ?? ''), stderr: '' };
    } catch (e) {
      const err = e as {
        status?: number | null;
        stdout?: string | Buffer;
        stderr?: string | Buffer;
        message?: string;
      };
      // 没拿到退出码（如 spawn 失败）→ -1，判定层会归到 unknown（判不了 ≠ 通过）
      const code = typeof err.status === 'number' ? err.status : -1;
      return {
        code,
        stdout: String(err.stdout ?? ''),
        stderr: String(err.stderr ?? err.message ?? ''),
      };
    }
  };
}

/** 解析引用为完整 sha（附带退出码，失败时文案要带它）；解析不出 `sha` 为 null */
function revParse(git: GitRunner, ref: string): { sha: string | null; code: number } {
  const r = git(['rev-parse', '--verify', `${ref}^{commit}`]);
  if (r.code !== 0) return { sha: null, code: r.code };
  const sha = r.stdout.trim();
  return sha ? { sha, code: 0 } : { sha: null, code: r.code };
}

/**
 * 判定 `commitId` 是否为基准 ref（默认 `origin/master`）的祖先。
 *
 * 执行顺序（每一步失败都**不抛错**，而是收敛成 `unknown` 并留下证据片段）：
 * 1. 白名单校验引用 → 不合法直接 `unknown`，不执行任何 git；
 * 2. `git rev-parse --verify <ref>^{commit}` → 目标解析成完整 sha（短 sha / HEAD / tag 都收敛）；
 * 3. `git rev-parse --verify <baseRef>^{commit}` → 基准 sha（解析不出记 `<unresolved>`）；
 * 4. `git merge-base --is-ancestor <sha> <baseRef>` → **按退出码**给结论。
 *
 * @param git      git 调用器（生产用 {@link commandServiceGitRunner}）
 * @param commitId 被校验的提交引用（原始入参，可能是短 sha / 完整引用 / HEAD）
 * @param baseRef  判定基准，默认 `origin/master`（可换成任意 ref，便于单测）
 */
export function resolveAncestorVerdict(
  git: GitRunner,
  commitId: string,
  baseRef: string = ANCESTOR_GUARD_BASE_REF,
): AncestorGuardVerdictResult {
  const raw = String(commitId ?? '').trim();

  // 1) 不合法引用：判不了，且**一条 git 都不跑**（把注入面关死在门口）
  if (!isSafeGitRef(raw)) {
    return {
      verdict: 'unknown',
      sha: raw,
      baseSha: ANCESTOR_GUARD_UNRESOLVED,
      detail: `目标 commit 引用非法（只允许 [A-Za-z0-9._/-]，拒绝空白与 shell 元字符），未执行任何 git: ${JSON.stringify(raw)}`,
    };
  }

  // 2) 目标 → 完整 sha（解析失败保留原值，便于对着提交记录搜）
  const target = revParse(git, raw);
  if (target.sha === null) {
    return {
      verdict: 'unknown',
      sha: raw,
      baseSha: ANCESTOR_GUARD_UNRESOLVED,
      detail: `git rev-parse ${raw} 退出码 ${target.code}（本地无此对象 / 引用不可解析）`,
    };
  }

  // 3) 基准 → 完整 sha（发布目录没 fetch 到 origin/master 时如实报「基准没了」）
  const base = isSafeGitRef(baseRef)
    ? revParse(git, baseRef)
    : { sha: null, code: -1 };
  if (base.sha === null) {
    return {
      verdict: 'unknown',
      sha: target.sha,
      baseSha: ANCESTOR_GUARD_UNRESOLVED,
      detail: `无法解析判定基准 ${baseRef}：git rev-parse 退出码 ${base.code}（发布目录未 fetch 到该 ref？）`,
    };
  }

  // 4) 只按退出码判：0 祖先 / 1 非祖先 / 其它（128 等）不可判
  const r = git(['merge-base', '--is-ancestor', target.sha, baseRef]);
  const detail = `git merge-base --is-ancestor 退出码 ${r.code}`;
  if (r.code === 0) return { verdict: 'ancestor', detail, sha: target.sha, baseSha: base.sha };
  if (r.code === 1) {
    return { verdict: 'not-ancestor', detail, sha: target.sha, baseSha: base.sha };
  }
  return {
    verdict: 'unknown',
    detail: `${detail}（非 0/1 ⇒ 不可判，不是「未合入」）`,
    sha: target.sha,
    baseSha: base.sha,
  };
}
