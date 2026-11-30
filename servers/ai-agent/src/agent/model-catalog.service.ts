import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientRegistry, Hy3Client, TokenHubClient } from '@kedouai/agent-core';

/**
 * 内置模型清单（三级回落的最后一级）。
 *
 * 注意：这里是**兜底**，不是真相源——真相源是 DB 字典 `llm_models`（运维在
 * admin「字典管理」维护），其次是 `TOKENHUB_MODELS` 环境变量。
 * 代码默认值与 .env 打架曾导致 hy4-preview 从下拉里消失，所以各级只在
 * 上一级不可用时生效，且每次回落都打 WARN。
 *
 * 模型 id 必须与实际生效的字典、Agent 定义和调用方逐字一致。
 * DeepSeek 默认值沿用 prod 字典的 deepseek-v4-flash / deepseek-v4-pro；
 * 网关别名是否出现在 /models 中不能代替调用验证，也不能自动触发模型版本迁移。
 */
export const BUILTIN_TOKENHUB_MODELS = [
  'deepseek-v4-pro',
  'deepseek-v4-flash',
  'deepseek-v4-pro-0813',
  'hy4-preview',
  'glm-5.3',
  'kimi-k3',
  'qwen3.5-plus',
  'minimax-m3',
].join(',');

export type ModelSource = 'db' | 'env' | 'builtin';

export interface ModelCatalogState {
  /** 当前生效来源 */
  source: ModelSource;
  /** 当前生效的模型 id 清单（不含 hy3） */
  models: string[];
  /** 最近一次成功同步时间 */
  lastSyncAt: string | null;
}

/**
 * 把字典拉取的异常渲染成一行可定位的日志文本。
 *
 * 为什么要单独抽：Node 的 `fetch` 失败时抛的 `TypeError` 的 `message` **恒为**
 * `fetch failed`，真正原因在 `error.cause` 里（`ECONNREFUSED` / `ETIMEDOUT` /
 * `ECONNRESET` / 超时）。只打 `message` 等于「知道失败了、不知道为什么」——
 * 2026-11-30 实测 59 小时 111 次拉取失败、两次各约 17 分钟的长窗口，就是这么熬的。
 *
 * 取值口径（白名单式，不做整对象倾倒）：
 * - `name`（如 `TimeoutError`）/ `message` / `code` / `cause.errors[]`；
 * - `cause` 是字符串时原样输出，`null`/`undefined` 时**不输出 `cause=` 空串**；
 * - 🔴 任何输入都不得产出 `[object Object]`（含裸对象、循环引用对象）。
 *
 * 本函数只负责**渲染**，不参与降级决策：拉取失败仍然只 WARN 并回落，
 * 绝不因为日志改好了就把异常抛出去。
 */
export function describeSyncError(e: unknown): string {
  if (e == null) return '未知错误（无异常对象）';
  if (typeof e === 'string') return e;

  const err = e as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
  const name = typeof err.name === 'string' ? err.name : '';
  const message = typeof err.message === 'string' ? err.message : '';

  let head = message || safeStringify(e);
  // `TimeoutError` 这类名字本身携带语义（message 里没有），补上前缀便于检索。
  // `Error` / `TypeError` 是默认名，前缀只会增加噪音，跳过。
  if (name && name !== 'Error' && name !== 'TypeError' && !head.includes(name)) {
    head = `${name}: ${head}`;
  }

  const details: string[] = [];
  collectCause(err.cause, details, 0);

  let text = head;
  if (details.length) text += `；cause=${details.join(' ← ')}`;
  if (typeof err.code === 'string' && err.code && !text.includes(err.code)) {
    text += `；code=${err.code}`;
  }
  return text;
}

/**
 * 递归收集 cause 链（含 undici 的 `AggregateError.errors[]`）的可读描述。
 * 限深 3 层：够穿透 `fetch → socket → 内层`，又不会在畸形对象上打转。
 */
function collectCause(cause: unknown, out: string[], depth: number): void {
  if (cause == null || depth > 3) return;
  if (typeof cause === 'string') {
    if (cause.trim()) out.push(cause.trim());
    return;
  }
  const c = cause as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    errors?: unknown;
    cause?: unknown;
  };
  if (typeof c.message === 'string' && c.message) {
    const name = typeof c.name === 'string' ? c.name : '';
    let line =
      name && name !== 'Error' && name !== 'TypeError' && !c.message.includes(name)
        ? `${name}: ${c.message}`
        : c.message;
    if (typeof c.code === 'string' && c.code && !line.includes(c.code)) {
      line += ` (code=${c.code})`;
    }
    out.push(line);
  } else {
    const line = safeStringify(cause);
    if (line) out.push(line);
  }
  // undici 把多个底层错误塞进 AggregateError.errors，真实错误码常在里面
  if (Array.isArray(c.errors)) {
    for (const inner of c.errors) collectCause(inner, out, depth + 1);
  }
  if (c.cause != null) collectCause(c.cause, out, depth + 1);
}

/** 安全字符串化：绝不返回 `[object Object]`，循环引用退化为一句可读提示 */
function safeStringify(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const o = v as { message?: unknown };
  if (typeof o.message === 'string' && o.message) return o.message;
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '[不可序列化的异常对象]';
  }
}

/** 把逗号分隔的模型配置解析成去重后的数组 */
function parseModelList(raw: string | undefined): string[] {
  const seen = new Set<string>();
  for (const item of (raw || '').split(',')) {
    const v = item.trim();
    if (v) seen.add(v);
  }
  return [...seen];
}

/**
 * 模型目录：维护 ClientRegistry 里的可用模型清单。
 *
 * 优先级 `DB 字典 → TOKENHUB_MODELS → 代码内置`（可用 MODEL_SOURCE 强制指定某一级）。
 * 启动时立即同步一次（避免空窗），之后按 MODEL_POLL_MS 轮询刷新；
 * 拉取失败只 WARN、保留当前清单，绝不因字典不可用导致 Agent 起不来。
 */
@Injectable()
export class ModelCatalogService {
  private readonly logger = new Logger(ModelCatalogService.name);
  private readonly systemServiceUrl: string;
  private readonly internalKey: string;
  private readonly dictCode: string;
  private readonly forcedSource: string;
  private readonly pollMs: number;

  private timer?: ReturnType<typeof setInterval>;
  private started = false;
  private state: ModelCatalogState = { source: 'builtin', models: [], lastSyncAt: null };

  constructor(
    private readonly configService: ConfigService,
    private readonly registry: ClientRegistry,
  ) {
    this.systemServiceUrl = (
      this.configService.get<string>('SYSTEM_SERVICE_URL', 'http://127.0.0.1:6004') || ''
    ).replace(/\/+$/, '');
    this.internalKey = this.configService.get<string>('INTERNAL_API_KEY', '') || '';
    this.dictCode = this.configService.get<string>('MODEL_DICT_CODE', 'llm_models') || 'llm_models';
    this.forcedSource = (this.configService.get<string>('MODEL_SOURCE', 'db') || 'db').toLowerCase();
    this.pollMs = Number(this.configService.get('MODEL_POLL_MS', '60000')) || 60000;
  }

  /** 由 AgentModule 在 onModuleInit 调用：首次同步 + 启动轮询 */
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.sync();
    this.timer = setInterval(() => {
      if (this.started) void this.sync();
    }, this.pollMs);
    this.logger.log(
      `模型目录已启动：source=${this.forcedSource}、字典=${this.dictCode}、轮询 ${this.pollMs}ms`,
    );
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  getState(): ModelCatalogState {
    return { ...this.state };
  }

  async sync(): Promise<void> {
    if (this.forcedSource === 'builtin') {
      this.apply(parseModelList(BUILTIN_TOKENHUB_MODELS), 'builtin');
      return;
    }
    if (this.forcedSource === 'env') {
      const envModels = parseModelList(this.configService.get<string>('TOKENHUB_MODELS'));
      this.apply(envModels.length ? envModels : parseModelList(BUILTIN_TOKENHUB_MODELS), envModels.length ? 'env' : 'builtin');
      return;
    }

    // 默认：DB 字典优先
    try {
      const dbModels = await this.fetchFromDict();
      if (dbModels.length) {
        this.apply(dbModels, 'db');
        return;
      }
      this.logger.warn(`字典 ${this.dictCode} 无启用项，回落至 TOKENHUB_MODELS`);
    } catch (e) {
      // 只增强日志可定位性；降级行为保持不变（仍然 WARN + 回落，绝不抛出去）。
      this.logger.warn(`字典拉取失败（${describeSyncError(e)}），回落至 TOKENHUB_MODELS`);
    }

    const envModels = parseModelList(this.configService.get<string>('TOKENHUB_MODELS'));
    if (envModels.length) {
      this.apply(envModels, 'env');
      return;
    }
    this.logger.warn('TOKENHUB_MODELS 未配置，回落至代码内置模型清单');
    this.apply(parseModelList(BUILTIN_TOKENHUB_MODELS), 'builtin');
  }

  /** 拉取字典启用项（服务间接口，需 x-internal-key） */
  private async fetchFromDict(): Promise<string[]> {
    const url = `${this.systemServiceUrl}/internal/dict/${this.dictCode}`;
    const res = await fetch(url, {
      headers: { 'x-internal-key': this.internalKey },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`status=${res.status}`);
    const body = (await res.json()) as { data?: Array<{ value?: string }> };
    const rows = Array.isArray(body?.data) ? body.data : [];
    const seen = new Set<string>();
    for (const row of rows) {
      const v = String(row?.value ?? '').trim();
      if (v) seen.add(v);
    }
    return [...seen];
  }

  /**
   * 用最新清单重建注册表。
   * 刻意 clear 后回填而非换实例：ClientRegistry 被 AgentEngine 等按引用注入。
   * hy3 由 Hy3Client 单独承载，每轮先补回；清单里若混入 'hy3' 必须跳过——
   * ClientRegistry 以 modelId 为 key，注册 TokenHubClient('hy3') 会**覆盖** Hy3Client。
   */
  private apply(models: string[], source: ModelSource): void {
    const WIRE_CLIENT_MODELS = new Set(['hy3']);
    const wireOnly = models.filter((m) => WIRE_CLIENT_MODELS.has(m));
    if (wireOnly.length) {
      this.logger.warn(
        `清单中的 ${wireOnly.join(', ')} 由专用 client 承载（非 TokenHub），已忽略以免覆盖注册`,
      );
    }
    const effective = models.filter((m) => !WIRE_CLIENT_MODELS.has(m));

    this.registry.clear();
    this.registry.register(new Hy3Client());
    for (const m of effective) {
      this.registry.register(new TokenHubClient(m));
    }
    const changed =
      this.state.source !== source || this.state.models.join(',') !== effective.join(',');
    this.state = { source, models: effective, lastSyncAt: new Date().toISOString() };
    if (changed) {
      this.logger.log(
        `模型清单已更新：来源=${source}、共 ${effective.length} 个（hy3 + ${effective.join(', ') || '无'}）`,
      );
    }
  }
}
