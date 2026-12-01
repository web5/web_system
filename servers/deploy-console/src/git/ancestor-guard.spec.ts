import { BadRequestException } from '@nestjs/common';
import {
  ANCESTOR_GUARD_DEFAULT_ACTION,
  ANCESTOR_GUARD_OVERRIDE_ENV,
  ANCESTOR_GUARD_POLICY,
  AncestorGuardDecisionInput,
  ancestorGuardAction,
  decideAncestorGuard,
  isAncestorGuardOverrideOn,
} from './ancestor-guard';

/**
 * 祖先校验的**策略层**（拿到结论后怎么处置）。
 *
 * 这里钉死的是「哪个环境拦、哪个环境只告警」以及覆写开关的语义 ——
 * 决策表被改动（例：把 dev 也改成 block）时必须先改这里，让变更在评审里可见。
 */
describe('祖先校验策略（decideAncestorGuard）', () => {
  const base: AncestorGuardDecisionInput = {
    verdict: 'not-ancestor',
    detail: 'git merge-base --is-ancestor 退出码 1',
    sha: 'abc1234def5678',
    baseSha: 'fff0000aaa1111',
    env: 'prod',
    branch: 'master',
    overrideValue: '',
  };
  const make = (patch: Partial<AncestorGuardDecisionInput>): AncestorGuardDecisionInput => ({
    ...base,
    ...patch,
  });

  describe('环境策略表', () => {
    it('prod=block / dev=block / staging=warn（2026-12-01 拍板：dev 也硬拦）', () => {
      expect(ANCESTOR_GUARD_POLICY.prod).toBe('block');
      expect(ANCESTOR_GUARD_POLICY.staging).toBe('warn'); // staging 未拍板，维持观察
      expect(ANCESTOR_GUARD_POLICY.dev).toBe('block'); // 2026-12-01 拍板变更（原 warn）
    });

    it('未列出的环境（local/test/数字 env）走默认 warn，不会凭空硬拦', () => {
      expect(ancestorGuardAction('local')).toBe(ANCESTOR_GUARD_DEFAULT_ACTION);
      expect(ancestorGuardAction('test')).toBe('warn');
      expect(ancestorGuardAction('prod-1')).toBe('warn'); // 精确匹配，不做前缀推断
    });
  });

  describe('ancestor → 一律放行', () => {
    it('ancestor + prod：pass，且留一行 INFO 证明守卫跑过', () => {
      const out = decideAncestorGuard(make({ verdict: 'ancestor' }));
      expect(out.disposition).toBe('pass');
      expect(out.level).toBe('info');
      expect(out.log).toMatch(/^INFO\[ANCESTOR-GUARD\]/);
    });
  });

  describe('not-ancestor', () => {
    it('not-ancestor + prod → 抛 BadRequestException（硬拦）', () => {
      expect(() => decideAncestorGuard(make({ verdict: 'not-ancestor', env: 'prod' }))).toThrow(
        BadRequestException,
      );
    });

    it('拦截文案保留 BLOCK 前缀与 sha/branch/origin/master/env 四个字段（排障靠它）', () => {
      let msg = '';
      try {
        decideAncestorGuard(make({ verdict: 'not-ancestor', env: 'prod', branch: 'master' }));
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg.startsWith('BLOCK[ANCESTOR-GUARD]')).toBe(true);
      expect(msg).toContain('NOT-ANCESTOR');
      expect(msg).toContain(`sha=${base.sha}`);
      expect(msg).toContain(`branch=${base.branch}`);
      expect(msg).toContain(`origin/master=${base.baseSha}`);
      expect(msg).toContain('env=prod');
    });

    it('not-ancestor + dev → 抛 BadRequestException（2026-12-01 拍板：dev 与 prod 同口径硬拦）', () => {
      expect(() => decideAncestorGuard(make({ verdict: 'not-ancestor', env: 'dev' }))).toThrow(
        BadRequestException,
      );
    });

    it('dev 拦截文案与 prod 同构（BLOCK 前缀 + 四字段），且 env=dev 可辨', () => {
      let msg = '';
      try {
        decideAncestorGuard(make({ verdict: 'not-ancestor', env: 'dev' }));
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg.startsWith('BLOCK[ANCESTOR-GUARD]')).toBe(true);
      expect(msg).toContain('NOT-ANCESTOR');
      expect(msg).toContain(`sha=${base.sha}`);
      expect(msg).toContain(`origin/master=${base.baseSha}`);
      expect(msg).toContain('env=dev');
    });

    it('not-ancestor + staging → 仍 warn（未拍板的环境维持观察，不误伤）', () => {
      const out = decideAncestorGuard(make({ verdict: 'not-ancestor', env: 'staging' }));
      expect(out.disposition).toBe('warn');
      expect(out.level).toBe('warn');
      expect(out.log).toMatch(/^WARN\[ANCESTOR-GUARD\]/);
      expect(out.log).toContain('NOT-ANCESTOR');
    });
  });

  describe('unknown（rc=128 / 基准不可解析）', () => {
    it('unknown + prod → 同样硬拦（判不了 ≠ 通过）', () => {
      expect(() =>
        decideAncestorGuard(make({ verdict: 'unknown', detail: '退出码 128', env: 'prod' })),
      ).toThrow(BadRequestException);
    });

    it('unknown 的文案必须与 not-ancestor 可区分（UNKNOWN_SHA vs NOT-ANCESTOR）', () => {
      let msg = '';
      try {
        decideAncestorGuard(make({ verdict: 'unknown', detail: '退出码 128', env: 'prod' }));
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain('UNKNOWN_SHA');
      expect(msg).not.toContain('NOT-ANCESTOR');
      expect(msg).toContain('128'); // 证据进文案
    });

    it('unknown + dev → 抛 BadRequestException（dev 与 prod 同口径：判不了 ≠ 通过）', () => {
      expect(() =>
        decideAncestorGuard(make({ verdict: 'unknown', detail: '退出码 128', env: 'dev' })),
      ).toThrow(BadRequestException);
    });

    it('unknown + staging → warn（uat 观察面，文案仍可区分 UNKNOWN_SHA）', () => {
      const out = decideAncestorGuard(
        make({ verdict: 'unknown', detail: '退出码 128', env: 'staging' }),
      );
      expect(out.disposition).toBe('warn');
      expect(out.level).toBe('warn');
      expect(out.log).toContain('UNKNOWN_SHA');
    });
  });

  describe(`覆写开关 ${ANCESTOR_GUARD_OVERRIDE_ENV}`, () => {
    it('三态语义：1 / true 视为开启，其它（含空串/0/false/yes）一律关闭', () => {
      expect(isAncestorGuardOverrideOn('1')).toBe(true);
      expect(isAncestorGuardOverrideOn(' TRUE ')).toBe(true);
      expect(isAncestorGuardOverrideOn('0')).toBe(false);
      expect(isAncestorGuardOverrideOn('false')).toBe(false);
      expect(isAncestorGuardOverrideOn('yes')).toBe(false); // 不做 shell 风格宽松解析
      expect(isAncestorGuardOverrideOn('')).toBe(false);
      expect(isAncestorGuardOverrideOn(undefined)).toBe(false);
    });

    it('开关开启时 prod 也放行，但必须留痕（OVERRIDE 前缀 + switch 名 + 判定值）', () => {
      const out = decideAncestorGuard(
        make({ verdict: 'not-ancestor', env: 'prod', overrideValue: '1' }),
      );
      expect(out.disposition).toBe('override');
      expect(out.level).toBe('warn'); // 例外必须 warn 级可见，不许静默
      expect(out.log).toMatch(/^OVERRIDE\[ANCESTOR-GUARD\]/);
      expect(out.log).toContain(ANCESTOR_GUARD_OVERRIDE_ENV);
      expect(out.log).toContain('verdict=not-ancestor');
    });

    it('开关关闭（0/false）时 prod 仍然硬拦', () => {
      for (const v of ['0', 'false', '']) {
        expect(() =>
          decideAncestorGuard(make({ verdict: 'not-ancestor', env: 'prod', overrideValue: v })),
        ).toThrow(BadRequestException);
      }
    });

    it('ancestor 不受开关影响：永远 pass（开关只对例外生效）', () => {
      const out = decideAncestorGuard(make({ verdict: 'ancestor', env: 'prod', overrideValue: '1' }));
      expect(out.disposition).toBe('pass');
    });
  });
});
