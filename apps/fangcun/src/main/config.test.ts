import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, parseEnvFile, publicSettings, resolveChannel, saveConfig } from './config';

describe('凭证文件解析（~/.env 风格）', () => {
  it('KEY=VALUE、export 前缀、引号、注释都认', () => {
    const values = parseEnvFile(
      [
        '# 注释行',
        'TOKENHUB_API_KEY=sk-abc123',
        'export TOKENHUB_BASE_URL="https://example.com/v1"',
        "TOKENHUB_MODELS='deepseek-v4-pro,deepseek-v4-flash'",
        '',
        '  不合法的一行  ',
        'EMPTY=',
        'QUOTED_HASH="a#b"',
        'TRAILING=value   # 行尾注释',
      ].join('\n'),
    );
    expect(values['TOKENHUB_API_KEY']).toBe('sk-abc123');
    expect(values['TOKENHUB_BASE_URL']).toBe('https://example.com/v1');
    expect(values['TOKENHUB_MODELS']).toBe('deepseek-v4-pro,deepseek-v4-flash');
    expect(values['EMPTY']).toBe('');
    expect(values['QUOTED_HASH']).toBe('a#b');
    expect(values['TRAILING']).toBe('value');
    expect(values['不合法的一行']).toBeUndefined();
  });

  it('CRLF 与多余空白不影响取值', () => {
    const values = parseEnvFile('A=1\r\nB = 2 \r\n');
    expect(values['A']).toBe('1');
    expect(values['B']).toBe('2');
  });
});

describe('模型通道优先级', () => {
  const base = {
    env: {},
    llm: {
      path: '/Users/x/env_config/llm.env',
      values: {
        TOKENHUB_API_KEY: 'llm-token',
        TOKENHUB_BASE_URL: 'https://tokenhub.example/v1',
        TOKENHUB_MODELS: 'deepseek-v4-pro,deepseek-v4-flash',
      },
    },
    file: { token: 'file-token', baseUrl: 'http://localhost:6000', provider: 'gateway' },
  };

  it('环境变量 > llm.env > config.json', () => {
    const resolved = resolveChannel({
      ...base,
      env: { token: 'env-token', baseUrl: 'https://env.example/v1', model: 'env-model', provider: 'openai' },
    });
    expect(resolved.token).toBe('env-token');
    expect(resolved.baseUrl).toBe('https://env.example/v1');
    expect(resolved.model).toBe('env-model');
    expect(resolved.provider).toBe('openai');
    expect(resolved.tokenSource).toBe('env');
  });

  it('没有环境变量时从 llm.env 取（自动切 openai，模型取列表第一个）', () => {
    const resolved = resolveChannel({ ...base, file: { token: 'file-token', baseUrl: 'http://localhost:6000' } });
    expect(resolved.token).toBe('llm-token');
    expect(resolved.baseUrl).toBe('https://tokenhub.example/v1');
    expect(resolved.model).toBe('deepseek-v4-pro');
    // 文件显式写了 gateway 也不算：只有「显式 provider」才覆盖自动判定；这里 file 没给 provider
    expect(resolved.provider).toBe('openai');
    expect(resolved.tokenSource).toBe('llm-env');
    expect(resolved.credentialPath).toBe('/Users/x/env_config/llm.env');
  });

  it('config.json 显式写了 gateway 就尊重它（即使 llm.env 有 openai 凭证）', () => {
    const resolved = resolveChannel({ ...base });
    expect(resolved.provider).toBe('gateway');
  });

  it('TOKENHUB 缺失时回落到 TOKENPLAN', () => {
    const resolved = resolveChannel({
      env: {},
      llm: {
        path: '/tmp/llm.env',
        values: {
          TOKENPLAN_API_KEY: 'plan-token',
          TOKENPLAN_BASE_URL: 'https://plan.example/v1',
          TOKENPLAN_MODELS: 'glm-4',
        },
      },
      file: {},
    });
    expect(resolved.token).toBe('plan-token');
    expect(resolved.baseUrl).toBe('https://plan.example/v1');
    expect(resolved.model).toBe('glm-4');
    expect(resolved.provider).toBe('openai');
    expect(resolved.tokenSource).toBe('llm-env');
  });

  it('三处都没有：provider=gateway、token 空、来源 none', () => {
    const resolved = resolveChannel({ env: {}, llm: { path: '/tmp/none.env', values: {} }, file: {} });
    expect(resolved.provider).toBe('gateway');
    expect(resolved.token).toBe('');
    expect(resolved.baseUrl).toBe('http://localhost:6000');
    expect(resolved.model).toBeUndefined();
    expect(resolved.tokenSource).toBe('none');
  });

  it('只有 config.json 有 token：来源标 config（不静默当成环境变量）', () => {
    const resolved = resolveChannel({
      env: {},
      llm: { path: '/tmp/none.env', values: {} },
      file: { token: 'file-token', provider: 'openai' },
    });
    expect(resolved.token).toBe('file-token');
    expect(resolved.tokenSource).toBe('config');
    expect(resolved.provider).toBe('openai');
  });
});


describe('保存设置（只读不泄露 + 权限 600）', () => {
  let dir = '';

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'scenariodesk-config-'));
    process.env['SCENARIO_APP_DIR'] = dir;
  });

  afterAll(async () => {
    delete process.env['SCENARIO_APP_DIR'];
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('own 模式写 token、平台模式清 token，文件权限 600', async () => {
    saveConfig({ credentialMode: 'own', baseUrl: 'https://byo.example/v1', model: 'm1', token: 'sk-test-123' });
    const raw = JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf-8')) as Record<string, unknown>;
    expect(raw['credentialMode']).toBe('own');
    expect(raw['token']).toBe('sk-test-123');
    const mode = (await stat(path.join(dir, 'config.json'))).mode & 0o777;
    expect(mode).toBe(0o600);

    const cfg = loadConfig();
    expect(cfg.credentialMode).toBe('own');
    expect(cfg.provider).toBe('openai');
    expect(cfg.tokenSource).toBe('config');

    saveConfig({ credentialMode: 'platform', token: '' });
    const after = JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf-8')) as Record<string, unknown>;
    expect(after['token']).toBeUndefined();
  });

  it('评测出题模型：写盘后能读回；空字符串清除并回落主模型', () => {
    saveConfig({ credentialMode: 'own', model: 'm-pro', evalModel: 'm-flash' });
    expect(loadConfig().evalModel).toBe('m-flash');
    expect(publicSettings(loadConfig()).evalModel).toBe('m-flash');

    saveConfig({ evalModel: '' });
    expect(loadConfig().evalModel).toBeUndefined();
    expect(loadConfig().model).toBe('m-pro');
  });

  it('设置页看到的字段里没有 token 值，只有 hasToken', () => {
    saveConfig({ credentialMode: 'own', token: 'sk-secret' });
    const view = publicSettings(loadConfig()) as unknown as Record<string, unknown>;
    expect(view['hasToken']).toBe(true);
    expect('token' in view).toBe(false);
    expect(JSON.stringify(view)).not.toContain('sk-secret');
  });
});
