import { ConfigService } from '@nestjs/config';
import { AgentRegistry, ClientRegistry, Hy3Client, TokenHubClient } from '@kedouai/agent-core';
import { Repository } from 'typeorm';
import { IntentService } from './intent/intent.service';
import { AgentConversation } from './memory/agent-conversation.entity';
import {
  BUILTIN_TOKENHUB_MODELS,
  ModelCatalogService,
  describeSyncError,
} from './model-catalog.service';

describe('ModelCatalogService 与意图分类默认模型', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    { source: 'db', models: 'deepseek/deepseek-flash', dictAvailable: true },
    { source: 'env', models: 'deepseek-v4-flash,hy4-preview', dictAvailable: false },
    { source: 'builtin', models: undefined, dictAvailable: false },
    { source: 'db', models: undefined, dictAvailable: false },
  ])('$source / dictAvailable=$dictAvailable 时分类不回退 hy3', async (scenario) => {
    const values: Record<string, string | undefined> = {
      MODEL_SOURCE: scenario.source,
      TOKENHUB_MODELS: scenario.models,
      INTENT_ROUTING_ENABLED: 'true',
    };
    const config = {
      get: (key: string, fallback?: string) => values[key] ?? fallback,
    } as ConfigService;
    jest.spyOn(global, 'fetch').mockImplementation(async () => {
      if (!scenario.dictAvailable) throw new Error('dictionary unavailable');
      return new Response(
        JSON.stringify({
          data: ['deepseek-v4-flash', 'deepseek-v4-pro', 'hy4-preview'].map((value) => ({ value })),
        }),
        { status: 200 },
      );
    });
    const flashChat = jest
      .spyOn(TokenHubClient.prototype, 'chat')
      .mockResolvedValue(JSON.stringify({ agentId: 'specialist', confidence: 0.95 }));
    const fallbackChat = jest.spyOn(Hy3Client.prototype, 'chat').mockResolvedValue('');
    const clients = new ClientRegistry();
    const selectClient = jest.spyOn(clients, 'getOrFallback');
    clients.register(new Hy3Client());
    for (const modelId of BUILTIN_TOKENHUB_MODELS.split(',')) {
      clients.register(new TokenHubClient(modelId));
    }
    const agents = new AgentRegistry();
    for (const agentId of ['general', 'specialist']) {
      agents.register({
        id: agentId,
        name: agentId,
        systemPrompt: agentId,
        model: 'deepseek-v4-flash',
        tools: [],
        maxSteps: 1,
        memory: { compactionThreshold: 20, keepRecent: 6, enabled: true },
      });
    }
    const intent = new IntentService({} as Repository<AgentConversation>, agents, clients, config);
    const catalog = new ModelCatalogService(config, clients);

    await catalog.sync();
    const result = await intent.resolve({ userInput: '处理一下这个请求', userId: 'test-user' });

    expect(result).toMatchObject({ agentId: 'specialist', via: 'llm' });
    expect(flashChat).toHaveBeenCalledTimes(1);
    expect(selectClient).toHaveBeenCalledWith('deepseek-v4-flash');
    expect(fallbackChat).not.toHaveBeenCalled();
    if (scenario.dictAvailable) {
      expect(catalog.getState()).toMatchObject({
        source: 'db',
        models: ['deepseek-v4-flash', 'deepseek-v4-pro', 'hy4-preview'],
      });
      expect(() => clients.get('deepseek/deepseek-flash')).toThrow('未注册');
    }
  });
});

/**
 * 回归：字典拉取失败时日志只打 `message`。
 *
 * `fetch failed` 这种 TypeError 的**真正原因在 cause 里**（ECONNREFUSED / ETIMEDOUT /
 * ECONNRESET / 超时），只打 message 等于「知道失败了、不知道为什么」，根因定不了
 * （2026-11 事故 59 小时 111 次拉取失败就是这么熬过来的）。
 * 判据：message + cause + code 都要出现，且**绝不**出现无意义的 `[object Object]`。
 */
describe('describeSyncError（字典拉取失败日志必须带 cause / code）', () => {
  it('TypeError: fetch failed + cause 带 ECONNREFUSED → 三要素齐全', () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6004'), {
      code: 'ECONNREFUSED',
    });
    // tsconfig target=ES2021，lib 里没有 ErrorOptions（ES2022），故用 Object.assign
    // 挂 cause —— 运行时与 `new TypeError(msg, { cause })` 完全等价。
    const err = Object.assign(new TypeError('fetch failed'), { cause });

    const text = describeSyncError(err);

    expect(text).toContain('fetch failed');
    expect(text).toContain('ECONNREFUSED');
    expect(text).toContain('connect ECONNREFUSED 127.0.0.1:6004');
    expect(text).not.toContain('[object Object]');
  });

  it('undici 的 AggregateError（cause.errors 里才是真 code）→ 内层 code 也要出来', () => {
    const inner = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const agg = Object.assign(new AggregateError([inner], 'aggregate connect failed'), {
      code: 'ETIMEDOUT',
    });
    const err = Object.assign(new TypeError('fetch failed'), { cause: agg });

    const text = describeSyncError(err);

    expect(text).toContain('fetch failed');
    expect(text).toContain('ETIMEDOUT');
    expect(text).toContain('aggregate connect failed');
    expect(text).not.toContain('[object Object]');
  });

  it('cause 是字符串 → 原样输出（不许丢、不许拼成 [object Object]）', () => {
    const err = new Error('dictionary unavailable');
    (err as Error & { cause?: unknown }).cause = 'socket hang up';

    const text = describeSyncError(err);

    expect(text).toContain('dictionary unavailable');
    expect(text).toContain('socket hang up');
    expect(text).not.toContain('[object Object]');
  });

  it('没有 cause → 不硬塞 cause= 空串，也不报错', () => {
    const text = describeSyncError(new Error('status=503'));

    expect(text).toContain('status=503');
    expect(text).not.toContain('cause=');
    expect(text).not.toContain('[object Object]');
  });

  it('超时（DOMException name=TimeoutError）→ 名字要看得出来是超时', () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';

    expect(describeSyncError(timeout)).toContain('TimeoutError');
  });

  it('脏入参（null / 字符串 / 循环引用对象）→ 不抛错、不产出 [object Object]', () => {
    expect(describeSyncError(null)).not.toContain('[object Object]');
    expect(describeSyncError('boom')).toContain('boom');

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const text = describeSyncError(circular);
    expect(text).not.toContain('[object Object]');
    expect(text.length).toBeGreaterThan(0);
  });
});
