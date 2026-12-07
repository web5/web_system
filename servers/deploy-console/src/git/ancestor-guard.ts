import { BadRequestException } from '@nestjs/common';

/**
 * 发布前祖先校验（ANCESTOR-GUARD）——策略与判定语义的**唯一真源**。
 *
 * ## 为什么需要它
 *
 * 发布平台拿 `commitId` 直接 `git fetch --all --prune` + `git reset --hard <commit>`，
 * 所以**任何已 push 的 sha 都能落盘并发出去**（含未合入 master 的功能分支提交）。
 * 发布前唯一相关的拦截是 check 阶段对 prod 判 `branch !== 'master'` 这个**字符串**——
 * 拿分支名当「已合入」的证明，而 commitId 本身零祖先校验。
 *
 * ## 红线：只在「发布时点」判，绝不做事后回查
 *
 * 判定基准必须是**本次发布 `syncToBranch` 内部那次 `fetch --all --prune` 拿到的
 * `origin/master`**，所以调用点必须排在 `syncToBranch` 之后。
 *
 * 🔴 **不许做成事后回查 / 离线审计**：本仓库 90 天内发生过 2 类历史改写
 * （整段重写导致旧 commit 与当前 master 无共同祖先；一次 master force-push 把
 * 若干 merge commit 抹成孤儿）。拿**当前** master 去回查**历史**发布记录，会把
 * 34（dev）+ 18（prod）条当时完全正常的发布全判违规。本守卫只对「当下这一次发布」判。
 *
 * ## 判定方式与退出码语义
 *
 * `git merge-base --is-ancestor <sha> origin/master`：
 * - `rc=0` → 是祖先（或就是它）→ 通过；
 * - `rc=1` → **不是**祖先 → 未合入；
 * - `rc=128`（或其它非 0/1）→ **不可判 UNKNOWN_SHA**。
 *
 * 🔴 `rc=128` **必须单独归类，不能混进「未合入」**：128 的成因是「本地没有这个对象」
 * （陌生 sha / 拼错 / 仓库被 gc 掉），语义上是「判不了」而不是「判它没合入」。
 * 两者处置可以相同（prod 都拦），但**文案必须可区分**，否则排障时会把
 * 「sha 不存在」误读成「分支没合」。
 */

/** 祖先校验结论 */
export type AncestorVerdict = 'ancestor' | 'not-ancestor' | 'unknown';

/** 命中非祖先 / 不可判时的处置动作 */
export type AncestorGuardAction = 'block' | 'warn';

/** 本次处置结果（用于决定调用方要不要打日志、打什么级别） */
export type AncestorGuardDisposition = 'pass' | 'warn' | 'override';

/**
 * 按环境的处置策略 —— **唯一拍板点**。
 *
 * 拍板「某环境硬拦」只需把下面的值改成 `'block'`（一处一个值），
 * 不需要动任何调用点或业务代码。
 *
 * 现状依据（近 90 天实测，`30-任务产物/2026-12-01-发布前置HEAD断言调研/02-…md`）：
 * dev 295 次发布 / 真·未合入 1 次（0.34%）；prod 288 次 / 真·未合入 0 次。
 * - `prod`：硬拦零误伤（0 次）⇒ `block`；
 * - `dev`：**2026-12-01 拍板：dev 也硬拦**（`block`）。依据=近 90 天 dev 真·未合入仅
 *   1 次/295 次，代价为「验完即合」的验证延后约 1.5h，可接受；确需发未合入 sha 时用
 *   覆写开关 `HEAD_GUARD_ALLOW_UNMERGED=1` 作**有痕例外**（打印 `OVERRIDE[ANCESTOR-GUARD]`）。
 * - `staging`：未拍板，维持 `warn`。
 */
export const ANCESTOR_GUARD_POLICY: Readonly<Record<string, AncestorGuardAction>> = {
  prod: 'block',
  staging: 'warn',
  dev: 'block',
};

/** 策略表未列出的环境（local/test/数字 env 等）默认动作：只告警，不阻断既有流程 */
export const ANCESTOR_GUARD_DEFAULT_ACTION: AncestorGuardAction = 'warn';

/**
 * 有痕覆写开关：设为 `1` 时放行「未合入 / 不可判」的 sha。
 *
 * 例外必须**留痕**——打印 `OVERRIDE[ANCESTOR-GUARD] …`（warn 级），
 * 不许做成静默跳过；否则闸门会退化成「有个开关但没人知道被用过」。
 */
export const ANCESTOR_GUARD_OVERRIDE_ENV = 'HEAD_GUARD_ALLOW_UNMERGED';

/** 判定基准：远端主干。发布目录 `syncToBranch` 已 `fetch --all --prune`，此刻是发布时点的 ref */
export const ANCESTOR_GUARD_BASE_REF = 'origin/master';

/** 日志文案前缀（排障/告警规则按前缀检索，不要改） */
export const BLOCK_PREFIX = 'BLOCK[ANCESTOR-GUARD]';
export const WARN_PREFIX = 'WARN[ANCESTOR-GUARD]';
export const OVERRIDE_PREFIX = 'OVERRIDE[ANCESTOR-GUARD]';
export const OK_PREFIX = 'INFO[ANCESTOR-GUARD]';

/** 判定结果（含证据字段，全部进日志文案，便于事后对齐） */
export interface AncestorGuardVerdictResult {
  verdict: AncestorVerdict;
  /** 结论文案里的证据片段，如 `git merge-base --is-ancestor 退出码 128` */
  detail: string;
  /** 被校验的 commit（尽量解析成完整 sha；解析失败时为原始输入） */
  sha: string;
  /** 判定基准 ref 的 sha（解析失败时为 `<unresolved>`） */
  baseSha: string;
}

/** 决策输入 */
export interface AncestorGuardDecisionInput extends AncestorGuardVerdictResult {
  /** 发布环境（pipeline.env）：prod / dev / staging / … */
  env: string;
  /** 目标分支（仅用于文案） */
  branch: string;
  /** 覆写开关的取值（未设置为空串） */
  overrideValue: string;
}

/** 决策输出 */
export interface AncestorGuardOutcome {
  verdict: AncestorVerdict;
  disposition: AncestorGuardDisposition;
  /** 需要写进流水线日志的文案（`pass` 时也有一行 INFO，便于确认守卫跑过） */
  log: string;
  /** 建议日志级别：warn 及以上时必须同时走 logger.warn（不许只落 DB 日志） */
  level: 'info' | 'warn';
}

/** 取环境对应的处置动作（未列出环境走默认 warn） */
export function ancestorGuardAction(env: string): AncestorGuardAction {
  return ANCESTOR_GUARD_POLICY[env] ?? ANCESTOR_GUARD_DEFAULT_ACTION;
}

/** 覆写开关是否开启（`1` / `true` 视为开启，其余一律视为关闭） */
export function isAncestorGuardOverrideOn(value: string | undefined): boolean {
  const v = (value ?? '').trim().toLowerCase();
  return v === '1' || v === 'true';
}

/** 组装证据片段（block / warn / override 三个文案共用同一组字段，避免口径漂移） */
function evidenceLine(input: AncestorGuardDecisionInput): string {
  return (
    `sha=${input.sha} branch=${input.branch} ` +
    `${ANCESTOR_GUARD_BASE_REF}=${input.baseSha} env=${input.env}`
  );
}

/** 结论短语：NOT-ANCESTOR / UNKNOWN_SHA —— 两者文案必须可区分（见文件头 rc=128 说明） */
function verdictTag(input: AncestorGuardDecisionInput): string {
  if (input.verdict === 'not-ancestor') {
    return `NOT-ANCESTOR 目标 commit 未合入 ${ANCESTOR_GUARD_BASE_REF}`;
  }
  return (
    `UNKNOWN_SHA 无法判定目标 commit 是否为 ${ANCESTOR_GUARD_BASE_REF} 的祖先` +
    `（${input.detail}）`
  );
}

/**
 * 按策略处置一次祖先校验结果。
 *
 * @throws BadRequestException 命中 `block` 且未开覆写开关时抛出（文案以 `BLOCK[ANCESTOR-GUARD]` 开头）
 */
export function decideAncestorGuard(input: AncestorGuardDecisionInput): AncestorGuardOutcome {
  if (input.verdict === 'ancestor') {
    return {
      verdict: input.verdict,
      disposition: 'pass',
      level: 'info',
      log: `${OK_PREFIX} OK ${evidenceLine(input)}`,
    };
  }

  // 非祖先 / 不可判：覆写开关优先（例外必须留痕，不许静默跳过）
  if (isAncestorGuardOverrideOn(input.overrideValue)) {
    return {
      verdict: input.verdict,
      disposition: 'override',
      level: 'warn',
      log:
        `${OVERRIDE_PREFIX} allowed unmerged ${evidenceLine(input)} ` +
        `verdict=${input.verdict} ${ANCESTOR_GUARD_OVERRIDE_ENV}=${input.overrideValue}`,
    };
  }

  if (ancestorGuardAction(input.env) === 'block') {
    throw new BadRequestException(
      `${BLOCK_PREFIX} ${verdictTag(input)}，拒绝发布：${evidenceLine(input)}`,
    );
  }

  return {
    verdict: input.verdict,
    disposition: 'warn',
    level: 'warn',
    log:
      `${WARN_PREFIX} ${verdictTag(input)}，当前环境放行：${evidenceLine(input)}` +
      `（env=${input.env} 按 ANCESTOR_GUARD_POLICY 仅告警；改成 'block' 即硬拦）`,
  };
}
