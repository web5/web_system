import { diffUncoveredModels } from './model-coverage';

/**
 * 跨层覆盖判据（纯函数）单测。
 *
 * 背景：2026-11 事故「配置能对上、运行时对不上」——模型清单三级兜底时第 2 级
 * （TOKENHUB_MODELS）缺 `deepseek-v4-flash`，agent 定义全都引用 flash，运行期静默
 * 回退 hy3，日志只有一句措辞像「agent 配错了」的 WARN。
 * 判据本身必须能脱离 DB / 网络单测：入参两份**纯字符串数组**。
 */
describe('diffUncoveredModels（生效清单 vs agent 引用清单）', () => {
  const BUILTIN_LEVEL2 = ['deepseek-v4-flash', 'hy4-preview'];

  it('① 清单缺 flash（第 2 级只有 2 项的真实取值）→ 返回该缺口', () => {
    expect(diffUncoveredModels(BUILTIN_LEVEL2, ['deepseek-v4-flash', 'glm-5.3'])).toEqual([
      'glm-5.3',
    ]);
    // 反过来：清单本身缺 flash 时 flash 必须被点名
    expect(diffUncoveredModels(['hy4-preview', 'glm-5.3'], ['deepseek-v4-flash'])).toEqual([
      'deepseek-v4-flash',
    ]);
  });

  it('② 清单全覆盖 → 返回空数组（正常情况不产生噪音）', () => {
    const effective = [
      'deepseek-v4-pro',
      'deepseek-v4-flash',
      'deepseek-v4-pro-0813',
      'hy4-preview',
      'glm-5.3',
      'kimi-k3',
      'qwen3.5-plus',
      'minimax-m3',
      'hy3',
    ];
    expect(
      diffUncoveredModels(effective, [
        'deepseek-v4-flash',
        'deepseek-v4-pro',
        'hy3',
        'hy4-preview',
      ]),
    ).toEqual([]);
    // 双方都为空同样安静
    expect(diffUncoveredModels([], [])).toEqual([]);
  });

  it('③-1 重复引用同一 model → 缺口只出现一次', () => {
    expect(
      diffUncoveredModels(['hy4-preview'], ['kimi-k3', 'kimi-k3', 'kimi-k3']),
    ).toEqual(['kimi-k3']);
  });

  it('③-2 空串 / 纯空白 / null / undefined → 忽略，不报缺口', () => {
    const dirty = ['', '   ', null, undefined, '\t\n'] as unknown as string[];
    expect(diffUncoveredModels(['hy4-preview'], dirty)).toEqual([]);
    // 清单里的脏值不产生「假覆盖」，但也绝不抛错
    const dirtyEffective = ['', '  ', null, undefined] as unknown as string[];
    expect(diffUncoveredModels(dirtyEffective, ['glm-5.3'])).toEqual(['glm-5.3']);
  });

  it('③-3 前后空白 → trim 后视为同一 model（不误报缺口）', () => {
    expect(diffUncoveredModels(['deepseek-v4-flash'], ['  deepseek-v4-flash ', 'deepseek-v4-flash\t'])).toEqual(
      [],
    );
  });

  it('③-4 大小写不同 → 算缺口（注册表按 modelId 逐字查，大小写不同真的会回退）', () => {
    // 不是误报：ClientRegistry 以 modelId 为 key，`DeepSeek-V4-Flash` 查不到
    // `deepseek-v4-flash`，runtime 会静默回退 hy3 —— 这种差异必须报出来。
    expect(diffUncoveredModels(['deepseek-v4-flash'], ['DeepSeek-V4-Flash'])).toEqual([
      'DeepSeek-V4-Flash',
    ]);
  });

  it('③-5 缺口顺序 = 首次引用顺序（日志可复现，便于比对）', () => {
    expect(diffUncoveredModels(['hy3'], ['b-model', 'a-model', 'b-model'])).toEqual([
      'b-model',
      'a-model',
    ]);
  });

  /**
   * ④ 2026-11-30 补：hy3 的「伪缺口」陷阱（上一轮漏的用例）。
   *
   * `hy3` 由 `Hy3Client` **单独注册**，刻意不在字典 / `TOKENHUB_MODELS` /
   * `BUILTIN_TOKENHUB_MODELS` 任何一级清单里（`ModelCatalogService.apply()` 还有
   * 白名单专门把混入清单的 hy3 剔掉，以免 `TokenHubClient('hy3')` 覆盖 `Hy3Client`）。
   *
   * 所以调用点传给本函数的 `effectiveModels` **必须**是「注册表全量 key」；
   * 一旦误用「某一级清单」当基准，所有引用 hy3 的 agent 都会变成假缺口。
   */
  it('④ hy3 出现在生效清单里即算覆盖；基准漏掉它就会造出假缺口', () => {
    // 正确基准（注册表全量 key 含 hy3）→ 引用 hy3 的 agent 全部算覆盖
    expect(diffUncoveredModels(['hy3', 'deepseek-v4-flash'], ['hy3', 'hy3', 'deepseek-v4-flash']))
      .toEqual([]);

    // 反向对照：基准漏掉 hy3（= 误用清单当基准）→ 会报 hy3 缺口。
    // 这条断言刻意保留，用来证明「本判据对基准敏感」——调用点的基准写错时它必红。
    expect(diffUncoveredModels(['deepseek-v4-flash'], ['hy3'])).toEqual(['hy3']);
  });
});
