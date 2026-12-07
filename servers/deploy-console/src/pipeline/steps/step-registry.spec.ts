import { buildBuiltinSteps, BuiltinExecutors } from './step-registry';

/**
 * 步骤注册表语义测试：锁定「分派由步骤元数据（category/commandMode/守卫）配置驱动」，
 * 任何步骤特性变化都从这里暴露，而不是散落在 engine 的 case 里。
 *
 * 2026-09-21：`restart` / `verify` 已下沉为发布流水线里的 DB action（见
 * `specs/pipeline-restart-verify-as-action/design.md`），注册表不再提供这两个步骤。
 */
describe('step-registry（内置步骤配置化声明）', () => {
  const stub = (): BuiltinExecutors =>
    ({
      check: { run: jest.fn() },
      pull: { run: jest.fn() },
      upload: { run: jest.fn() },
      apply: { run: jest.fn() },
      version: { run: jest.fn() },
      pointer: { run: jest.fn() },
      cleanup: { run: jest.fn() },
      syncRuntime: { run: jest.fn() },
      gcRuntime: { run: jest.fn() },
      dispatchConfig: { run: jest.fn() },
    }) as unknown as BuiltinExecutors;

  const registry = buildBuiltinSteps(stub());
  const p = (over: Record<string, unknown> = {}) =>
    ({ moduleType: undefined, reuseArtifact: false, skipVerify: false, ...over }) as never;

  it('步骤齐全（restart / verify 已下沉；prebuild 已去内置 = 普通脚本节点；gc-runtime 为回收内置步骤；dispatch-config 为发布流水线配置下发），category 与 commandMode 正确', () => {
    expect(Object.keys(registry).sort()).toEqual(
      ['apply', 'build', 'check', 'cleanup', 'dispatch-config', 'gc-runtime', 'pointer', 'pull', 'sync-runtime', 'upload', 'version'],
    );
    expect(registry.check).toMatchObject({ category: 'semantic', commandMode: 'base' });
    expect(registry.pull).toMatchObject({ category: 'code', commandMode: 'override' });
    expect(registry.build).toMatchObject({ category: 'build', commandMode: 'required' });
    expect(registry.upload).toMatchObject({ category: 'deploy', commandMode: 'override' });
    expect(registry.apply).toMatchObject({ category: 'deploy', commandMode: 'none' });
    expect(registry.version).toMatchObject({ category: 'semantic', commandMode: 'none' });
    expect(registry.pointer).toMatchObject({ category: 'semantic', commandMode: 'none' });
    expect(registry.cleanup).toMatchObject({ category: 'cleanup', commandMode: 'override' });
    expect(registry['sync-runtime']).toMatchObject({ category: 'deploy', commandMode: 'none' });
    // 回收：cleanup 语义 + 纯内置（保护集判据是平台知识，编排不能改写它怎么删）
    expect(registry['gc-runtime']).toMatchObject({ category: 'cleanup', commandMode: 'none' });
    // 配置下发（#8493）：deploy 语义 + 纯内置（下发内容由配置中心渲染，编排不能改写正文）
    expect(registry['dispatch-config']).toMatchObject({ category: 'deploy', commandMode: 'none' });
  });

  it('gc-runtime 有内置执行体，且不因模块类型/复用产物被守卫跳过（每条流水线都要回收）', () => {
    expect(typeof registry['gc-runtime'].run).toBe('function');
    expect(registry['gc-runtime'].skip).toBeUndefined();
  });

  it('restart / verify 不再有内置执行体（下沉为发布节点 DB action，护栏）', () => {
    expect(registry.restart).toBeUndefined();
    expect(registry.verify).toBeUndefined();
  });

  it('build 无内置执行体（required：必须命令驱动）', () => {
    expect(registry.build.run).toBeUndefined();
  });

  describe('守卫 skip（实例快照/类型决定跳过）', () => {
    it('复用产物跳过 拉取/构建/投递', () => {
      for (const s of ['pull', 'build', 'upload']) {
        expect(registry[s].skip!(p({ reuseArtifact: true }))).toBe(true);
      }
    });

    it('后端模块：upload/pointer 跳过，apply 执行', () => {
      const backend = p({ moduleType: 'backend' });
      expect(registry.upload.skip!(backend)).toBe(true);
      expect(registry.pointer.skip!(backend)).toBe(true);
      expect(registry.apply.skip!(backend)).toBe(false);
    });

    it('前端模块：apply 跳过，upload/pointer 执行', () => {
      const fe = p({ moduleType: 'micro-frontend' });
      // 前端类没有 dist 要落地：切指针即生效，apply 对它无意义
      expect(registry.apply.skip!(fe)).toBe(true);
      expect(registry.upload.skip!(fe)).toBe(false);
      expect(registry.pointer.skip!(fe)).toBe(false);
    });

    it('复用产物时 apply 也跳过（不重复生效一次旧版本）', () => {
      expect(registry.apply.skip!(p({ moduleType: 'backend', reuseArtifact: true }))).toBe(true);
    });

    it('check/version/cleanup 无守卫（恒执行/由步骤序列控制）', () => {
      expect(registry.check.skip).toBeUndefined();
      expect(registry.version.skip).toBeUndefined();
      expect(registry.cleanup.skip).toBeUndefined();
    });
  });

  /**
   * 🔴 绑定断言（不是「有没有 afterRun」，而是「afterRun 绑到谁」）。
   *
   * `pull.afterRun` 是**脚本驱动拉码时唯一的平台收尾钩子**：`pipeline.service.ts` 的
   * `:2193 / :2370 / :2450` 三条路径里，后两条（v5 脚本节点、orchestration 任务）**不走
   * `PullExecutor.run()`**，只回调 `builtinSteps.pull.afterRun`。发布前祖先校验（9457）
   * 埋在 `PullExecutor.afterSync()` 顶部，正是靠这根线才覆盖到脚本路径。
   *
   * ⇒ 一旦有人把这行改成 `ex.pull.run`、或改成空实现/删掉，prod 硬拦会**静默失效**
   * （编译不报错、其它用例全绿），所以必须由本用例钉住。
   */
  describe('pull.afterRun 绑定（脚本驱动拉码的唯一平台收尾钩子）', () => {
    it('afterRun 委托给 PullExecutor.afterSync，且只调用一次、透传原 ctx', async () => {
      const afterSync = jest.fn().mockResolvedValue(undefined);
      const ex = {
        ...stub(),
        pull: { run: jest.fn(), afterSync },
      } as unknown as BuiltinExecutors;
      const reg = buildBuiltinSteps(ex);
      const ctx = p() as never; // 注册表不读字段，只透传

      expect(typeof reg.pull.afterRun).toBe('function');
      await reg.pull.afterRun!(ctx as never);

      expect(afterSync).toHaveBeenCalledTimes(1);
      expect(afterSync).toHaveBeenCalledWith(ctx);
    });

    // ⚠️ 与上一条互补，缺一即漏：本条（run 零调用）单独拦不住「afterRun 改成空实现」
    // （`afterRun: () => {}`）——空实现时 run 当然 0 次；空实现这条变异由上一条
    // （afterSync 必须被调用）拦。故两条必须并存，别删上一条。
    it('afterRun 不是转发到 run（两条路径语义不同：run 会 syncToBranch，脚本路径已自行拉码）', async () => {
      const run = jest.fn();
      const ex = {
        ...stub(),
        pull: { run, afterSync: jest.fn() },
      } as unknown as BuiltinExecutors;
      const reg = buildBuiltinSteps(ex);
      // 🔴 原写法 `expect(reg.pull.afterRun).not.toBe(reg.pull.run)` 是 tautology：
      // buildBuiltinSteps 里 run / afterRun 都是新建的箭头包装函数，引用永不相同，
      // 无论 afterRun 指向 run（`afterRun: ex.pull.run`）还是转调 run
      // （`afterRun: (ctx) => ex.pull.run(ctx)`），原断言都照样绿 —— 2026-12-07 变异实证。
      await reg.pull.afterRun!(p() as never);
      // 真判据：调用 afterRun 不得把 pull.run 执行一次（afterRun 应只委托 afterSync）。
      expect(run).toHaveBeenCalledTimes(0);
    });
  });
});
