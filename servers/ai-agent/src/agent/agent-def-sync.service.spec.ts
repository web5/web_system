import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AgentRegistry, ClientRegistry, ToolRegistry } from '@kedouai/agent-core';
import { McpService } from '../mcp/mcp.service';
import { AgentDefSyncService } from './agent-def-sync.service';
import { ModelCatalogService, ModelSource } from './model-catalog.service';

/**
 * 回归：knowledge 工具的装配规则（开放决策 7 = C）。
 *
 * - 按集合操作的工具（knowledge_search/ingest/delete）：必须显式 config.collectionId，缺则跳过；
 * - 集合无关的工具（knowledge_list/status）：只要 agent 绑定 ≥1 个集合就应注册。
 *
 * 曾经的反例：knowledge_list 未配 collectionId 被一并跳过 → 运行时报「工具 knowledge_list 未注册」。
 */
describe('AgentDefSyncService.registerMcpCapabilities', () => {
  function setup(
    capabilities: Array<Record<string, unknown>>,
    opts: {
      mcpAvailable?: boolean;
      model?: string;
      registeredModels?: string[];
      /** 当前生效来源（仅影响告警措辞） */
      source?: ModelSource;
      /** undefined = 缺省视为「已完成首轮同步」；显式 null = 未就绪 */
      lastSyncAt?: string | null;
      /** env 级 TOKENHUB_MODELS，用于「配置里有但未生效」的分类判定 */
      tokenhubModels?: string;
    } = {},
  ) {
    const configService = {
      get: (key: string, fallback?: string) => {
        if (key === 'AI_SERVICE_URL') return 'http://ai-service.test';
        if (key === 'TOKENHUB_MODELS') return opts.tokenhubModels;
        return fallback;
      },
    } as unknown as ConfigService;
    const agentRegistry = { upsert: jest.fn() } as unknown as AgentRegistry;
    const toolRegistry = { has: jest.fn().mockReturnValue(false) } as unknown as ToolRegistry;
    const registerMcpTool = jest.fn();
    const mcpService = {
      isAvailable: () => opts.mcpAvailable !== false,
      registerMcpTool,
    } as unknown as McpService;
    // 注册表键 = 网关 model id（= BUILTIN_TOKENHUB_MODELS）；模型清单由用例注入
    const clientRegistry = {
      listModels: () =>
        (opts.registeredModels ?? ['hy3', 'deepseek-v4-flash']).map((id) => ({
          id,
          displayName: id,
          available: true,
        })),
    } as unknown as ClientRegistry;
    const modelCatalog = {
      getState: () => ({
        source: opts.source ?? 'db',
        models: [],
        lastSyncAt: opts.lastSyncAt === undefined ? '2026-11-30T00:00:00.000Z' : opts.lastSyncAt,
      }),
    } as unknown as ModelCatalogService;

    const rows = [
      {
        id: 'web-system-dev',
        name: 'web_system 研发助手',
        systemPrompt: 'p',
        model: opts.model ?? 'deepseek-v4-flash',
        capabilities,
      },
    ];
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => rows,
    }) as unknown as typeof fetch;

    const svc = new AgentDefSyncService(
      configService,
      agentRegistry,
      toolRegistry,
      mcpService,
      clientRegistry,
      modelCatalog,
    );
    return { svc, registerMcpTool, agentRegistry };
  }

  function registeredNames(registerMcpTool: jest.Mock): string[] {
    return registerMcpTool.mock.calls.map((call) => (call[1] as { name: string }).name);
  }

  it('knowledge_list 无 config.collectionId，但 agent 已绑定集合 → 仍注册', async () => {
    const { svc, registerMcpTool } = setup([
      { type: 'mcp', ref: 'knowledge/knowledge_list', enabled: true },
      {
        type: 'mcp',
        ref: 'knowledge/knowledge_search',
        enabled: true,
        config: { collectionId: 'ws-arch' },
      },
    ]);

    await svc.sync();

    expect(registeredNames(registerMcpTool)).toEqual(['knowledge_list', 'knowledge_search']);
  });

  it('agent 未绑定任何集合 → 集合无关的知识工具也不注册', async () => {
    const { svc, registerMcpTool } = setup([
      { type: 'mcp', ref: 'knowledge/knowledge_list', enabled: true },
    ]);

    await svc.sync();

    expect(registerMcpTool).not.toHaveBeenCalled();
  });

  it('按集合操作的工具缺 config.collectionId → 跳过（装配错误，不静默放行）', async () => {
    const { svc, registerMcpTool } = setup([
      { type: 'mcp', ref: 'knowledge/knowledge_search', enabled: true },
      { type: 'mcp', ref: 'knowledge/knowledge_list', enabled: true },
    ]);

    await svc.sync();

    expect(registeredNames(registerMcpTool)).toEqual([]);
  });

  it('非 knowledge 模块的 MCP 能力不受集合绑定约束', async () => {
    const { svc, registerMcpTool } = setup([
      { type: 'mcp', ref: 'deploy/list_modules', enabled: true },
    ]);

    await svc.sync();

    expect(registeredNames(registerMcpTool)).toEqual(['list_modules']);
  });

  /**
   * 回归：MCP_GATEWAY_URL 未配置时不得静默跳过。
   * 真实事故：dev 环境 .env 缺 MCP_GATEWAY_URL → 所有 mcp 能力未注册，
   * 服务日志毫无异常，直到 Playground 报「工具 knowledge_list 未注册」才暴露。
   */
  it('MCP 网关未配置 → 跳过注册并显式告警（不静默失败）', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { svc, registerMcpTool } = setup(
        [
          { type: 'mcp', ref: 'knowledge/knowledge_list', enabled: true },
          {
            type: 'mcp',
            ref: 'knowledge/knowledge_search',
            enabled: true,
            config: { collectionId: 'ws-arch' },
          },
        ],
        { mcpAvailable: false },
      );

      await svc.sync();

      expect(registerMcpTool).not.toHaveBeenCalled();
      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('MCP_GATEWAY_URL');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('MCP 网关未配置的告警只打一次（30s 轮询不刷屏）', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { svc } = setup(
        [{ type: 'mcp', ref: 'knowledge/knowledge_list', enabled: true }],
        { mcpAvailable: false },
      );

      await svc.sync();
      await svc.sync();

      const hits = warnSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes('MCP_GATEWAY_URL'));
      expect(hits).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  /** 收集「未注册」类 ERROR 文本（30s 轮询会调用多次，按文本聚合） */
  function coverageErrors(spy: jest.SpyInstance): string[] {
    return spy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('未注册'));
  }

  /**
   * 2026-11-30 事故回归：定义里的 model 与**当前生效清单**不一致时，
   * `getOrFallback` 不抛错、只静默回退 hy3 —— 必须由同步器大声报出来，
   * 并且要能区分「agent 写错了」与「清单缺项」两类原因。
   * 反例用未注册的 id，断言「不一致必告警」，不依赖某种模型命名格式。
   */
  describe('assertCatalogCoverage（跨层覆盖判据）', () => {
    it('未注册的 model id → 打 error，且同一缺口只报一次', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const { svc } = setup([], { model: 'unregistered-model' });

        await svc.sync();
        await svc.sync();

        const hits = coverageErrors(errorSpy);
        expect(hits).toHaveLength(1);
        expect(hits[0]).toContain('静默回退 hy3');
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('改为注册表键 → 不告警', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const { svc } = setup([], { model: 'deepseek-v4-flash' });

        await svc.sync();

        expect(coverageErrors(errorSpy)).toHaveLength(0);
      } finally {
        errorSpy.mockRestore();
      }
    });

    /**
     * 🔴 上一轮漏掉的关键用例（也是本轮最容易踩的坑）。
     *
     * hy3 由 `Hy3Client` **单独注册**，刻意不在字典 / `TOKENHUB_MODELS` /
     * `BUILTIN_TOKENHUB_MODELS` 任何一级清单里（`apply()` 还有白名单专门把它剔掉，
     * 以免 `TokenHubClient('hy3')` 覆盖 `Hy3Client`）。
     * 所以判据基准**必须**取注册表全量 key；一旦改用「清单」当基准，
     * 所有引用 hy3 的 agent 都会被误报成缺口 → 每 30s 一条假 ERROR。
     */
    it('hy3 只在注册表、不在任何一级清单里 → 绝不误报为缺口', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const { svc } = setup([], {
          model: 'hy3',
          registeredModels: ['hy3', 'deepseek-v4-flash'],
          // env 清单里也没有 hy3（真实取值就是如此）
          tokenhubModels: 'deepseek-v4-flash,deepseek-v4-pro',
        });

        await svc.sync();

        expect(coverageErrors(errorSpy)).toHaveLength(0);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('告警带上「当前生效来源」与「受影响 agent 数」', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const { svc } = setup([], { model: 'kimi-k3', source: 'env' });

        await svc.sync();

        const hits = coverageErrors(errorSpy);
        expect(hits).toHaveLength(1);
        expect(hits[0]).toContain('当前来源=env');
        expect(hits[0]).toContain('1 个 agent 受影响');
        expect(hits[0]).toContain('缺失=[kimi-k3]');
        expect(hits[0]).toContain('已注册=[');
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('分类②：配置级清单里有、但没进当前生效清单 → 报「当前生效清单缺该 model」', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        // glm-5.3 在 BUILTIN_TOKENHUB_MODELS 里，但当前注册表只有 hy3
        const { svc } = setup([], { model: 'glm-5.3', registeredModels: ['hy3'] });

        await svc.sync();

        const hits = coverageErrors(errorSpy);
        expect(hits).toHaveLength(1);
        expect(hits[0]).toContain('当前生效清单缺该 model');
        expect(hits[0]).toContain('glm-5.3');
        expect(hits[0]).not.toContain('agent 引用了不存在的 model');
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('分类①：任何一级清单都没有该 id → 报「agent 引用了不存在的 model」', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const { svc } = setup([], { model: 'totally-made-up-model' });

        await svc.sync();

        const hits = coverageErrors(errorSpy);
        expect(hits).toHaveLength(1);
        expect(hits[0]).toContain('agent 引用了不存在的 model');
        expect(hits[0]).toContain('totally-made-up-model');
        expect(hits[0]).not.toContain('当前生效清单缺该 model');
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('正常态（清单覆盖全部 enabled agent）→ 零 ERROR 噪音', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const { svc } = setup([], {
          model: 'deepseek-v4-flash',
          registeredModels: [
            'hy3',
            'deepseek-v4-pro',
            'deepseek-v4-flash',
            'deepseek-v4-pro-0813',
            'hy4-preview',
            'glm-5.3',
            'kimi-k3',
            'qwen3.5-plus',
            'minimax-m3',
          ],
        });

        await svc.sync();
        await svc.sync();

        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('模型清单首轮尚未同步完（lastSyncAt=null）→ 暂不判，避免启动时序假告警', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const { svc } = setup([], { model: 'unregistered-model', lastSyncAt: null });

        await svc.sync();

        expect(coverageErrors(errorSpy)).toHaveLength(0);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });
});
