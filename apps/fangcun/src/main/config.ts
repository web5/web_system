import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * 模型通道提供方：
 *   gateway —— 走 web_system 的 /api/ai-agent/agent/run（SSE，自家事件协议）
 *   openai  —— 直连 OpenAI 兼容端点（TokenHub / DeepSeek / 通义 / GLM 等），`${base}/chat/completions`
 * 桌面产品要「模型无关」，所以通道是配置项，不是代码分支。
 */
export type ModelProvider = 'gateway' | 'openai';

/** 应用私有目录：配置 / 审计 / 索引都在这下面（与原型 ~/.agentartifact 区分开） */
export const APP_DIR_NAME = '.fangcun';
/** 旧数据目录（改名前的 .scenariodesk）；启动时一次性复制到新目录，旧目录保留 */
export const LEGACY_APP_DIR_NAME = '.scenariodesk';

export interface AppConfig {
  /** 通道提供方 */
  provider: ModelProvider;
  /** 基址（gateway = 网关根；openai = 形如 https://xxx/v1） */
  baseUrl: string;
  /** 模型通道 token（U4：运行期读，不入库、不写进代码） */
  token: string;
  model?: string;
  /**
   * 评测出题用的模型（可选）：出题/校验是「大批量、低难度」调用，
   * 用便宜快的模型比用主模型省钱省时；留空 = 沿用 model。
   */
  evalModel?: string;
  /** 当前场景包 id */
  packId: string;
  /** file.read 等本地工具的路径白名单，默认仅 home（D-17：越界需用户显式加白） */
  allowedRoots: string[];
  /** 声明要建索引的目录（05 §5.1 的「用户只答是/否」在 M1，V1 先显式声明） */
  indexRoots: string[];
  /** 是否开启增量索引（fs.watch + 对账）；默认开，显式 false 才关 */
  indexWatch: boolean;
  /** 增量索引兜底对账间隔（分钟）；事件会丢，靠它追上 */
  indexReconcileMinutes: number;
  /** 允许写入的目录（F5）：默认只有 ~/.scenariodesk/artifacts */
  writeRoots: string[];
  /**
   * 行情取数通道（S2）：
   *   auto    —— 本机有 westock CLI 就用它（富字段），否则落到 qt.gtimg.cn
   *   gtimg   —— 只用 HTTPS 直连（零依赖、零子进程，安全基线内）
   *   westock —— 只用本机 CLI（失败即报错，不静默换源）
   * 🔴 两个来源都是腾讯同一口径（skill `橙子量化` 12 §九），不构成混源；
   *    CLI 是「固定二进制 + 校验过的代码参数 + 无 shell + 超时」的受限子进程。
   */
  quoteProvider: QuoteProvider;
  /** westock CLI 路径（默认 ~/.local/bin/westock） */
  quoteBin: string;
  /** token 从哪来（排障与状态栏展示；不记录 token 值本身） */
  tokenSource: TokenSource;
  /** 凭证文件路径（默认 ~/env_config/llm.env，可用 SCENARIO_LLM_ENV 覆盖） */
  credentialPath: string;
  /**
   * 凭证模式（A1 定案）：
   *   platform —— 平台统一体验账号（懒人路径，本机计量体验额度）
   *   own      —— 用户自己开通的 token 账户（BYO key，存本机 config.json，权限 600）
   */
  credentialMode: CredentialMode;
  /** 平台体验额度（token 数，本机计量；仅 platform 模式生效） */
  trialQuotaTokens: number;
  /** 用户选的工作区根目录（方寸空间 的上一级）；未选时为 undefined */
  workspaceRoot?: string;
  workspaceId?: string;
  workspaceName?: string;
  /** 界面/空间语言（首次安装选择；目录名按它生成） */
  locale: WorkspaceLocale;
}

export type TokenSource = 'env' | 'llm-env' | 'config' | 'none';
export type CredentialMode = 'platform' | 'own';
export type WorkspaceLocale = 'zh-CN' | 'en-US';

/** 默认体验额度：20 万 tokens —— 够写十几篇文章，用完后引导用户换成自己的 Key */
export const DEFAULT_TRIAL_QUOTA = 200_000;

export type QuoteProvider = 'auto' | 'gtimg' | 'westock';

/**
 * 解析 `KEY=VALUE` 形式的凭证文件（~/.env 风格）。
 * 支持 `export ` 前缀、单/双引号、`#` 注释、行尾空白；非法行直接跳过（凭证文件不该因为一行写错就整份失效）。
 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = (m[2] ?? '').trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[m[1] as string] = value;
  }
  return out;
}

/** 凭证文件路径：默认 `~/env_config/llm.env`（AGENTS 规定的唯一凭证来源），可用 SCENARIO_LLM_ENV 覆盖 */
export function defaultLlmEnvPath(): string {
  return process.env['SCENARIO_LLM_ENV'] ?? path.join(homedir(), 'env_config', 'llm.env');
}

function readLlmEnvFile(): { path: string; values: Record<string, string> } {
  const file = defaultLlmEnvPath();
  try {
    return { path: file, values: parseEnvFile(readFileSync(file, 'utf-8')) };
  } catch {
    // 不存在 / 不可读：不报错，回落到 config.json（打包后 .app 也可能没有这个文件）
    return { path: file, values: {} };
  }
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

export interface ChannelResolution {
  provider: ModelProvider;
  baseUrl: string;
  token: string;
  model?: string;
  /** 评测出题模型覆盖（来自 config.json，缺省无） */
  evalModel?: string;
  tokenSource: TokenSource;
  credentialPath: string;
}

/**
 * 模型通道优先级（**只读凭证，不写**）：
 *   ① 进程环境变量（dev-with-llm.sh / 临时覆盖）
 *   ② ~/env_config/llm.env（唯一凭证来源；TOKENHUB_* 优先，TOKENPLAN_* 兜底）
 *   ③ ~/.scenariodesk/config.json（旧路径；不建议写 token）
 * provider 不显式配置时：凭证来自 llm.env 且带 baseUrl → openai，否则 gateway。
 */
export function resolveChannel(input: {
  /** 缺省按 platform（兼容旧配置） */
  mode?: CredentialMode;
  env: { token?: string; baseUrl?: string; model?: string; provider?: string };
  llm: { path: string; values: Record<string, string> };
  file: { token?: string; baseUrl?: string; model?: string; provider?: string; evalModel?: string };
}): ChannelResolution {
  const mode: CredentialMode = input.mode === 'own' ? 'own' : 'platform';

  // 自己的 Key：只认「用户自己填的」那一份（config.json / 临时环境变量），不混平台凭证
  if (mode === 'own') {
    const token = firstNonEmpty(input.env.token, input.file.token) ?? '';
    const baseUrl = firstNonEmpty(input.env.baseUrl, input.file.baseUrl) ?? 'http://localhost:6000';
    const model = firstNonEmpty(input.env.model, input.file.model);
    const providerRaw = firstNonEmpty(input.env.provider, input.file.provider);
    const provider: ModelProvider = providerRaw === 'gateway' ? 'gateway' : 'openai';
    return {
      provider,
      baseUrl,
      token,
      ...(model ? { model } : {}),
      ...(input.file.evalModel ? { evalModel: input.file.evalModel } : {}),
      tokenSource: firstNonEmpty(input.env.token) ? 'env' : firstNonEmpty(input.file.token) ? 'config' : 'none',
      credentialPath: input.llm.path,
    };
  }

  const v = input.llm.values;
  const pickLlm = (...keys: string[]): string | undefined => firstNonEmpty(...keys.map((k) => v[k]));
  const llmToken = pickLlm('TOKENHUB_API_KEY', 'TOKENPLAN_API_KEY');
  const llmBase = pickLlm('TOKENHUB_BASE_URL', 'TOKENPLAN_BASE_URL');
  const llmModels = pickLlm('TOKENHUB_MODELS', 'TOKENPLAN_MODELS');
  const llmModel = llmModels?.split(',')[0]?.trim();

  const token = firstNonEmpty(input.env.token, llmToken, input.file.token) ?? '';
  const baseUrl = firstNonEmpty(input.env.baseUrl, llmBase, input.file.baseUrl) ?? 'http://localhost:6000';
  const model = firstNonEmpty(input.env.model, llmModel, input.file.model);
  const explicitProvider = firstNonEmpty(input.env.provider, input.file.provider);
  const provider: ModelProvider =
    explicitProvider === 'openai' || explicitProvider === 'gateway'
      ? explicitProvider
      : llmToken && llmBase
        ? 'openai'
        : 'gateway';

  const tokenSource: TokenSource = firstNonEmpty(input.env.token)
    ? 'env'
    : llmToken
      ? 'llm-env'
      : firstNonEmpty(input.file.token)
        ? 'config'
        : 'none';

  return {
    provider,
    baseUrl,
    token,
    ...(model ? { model } : {}),
    ...(input.file.evalModel ? { evalModel: input.file.evalModel } : {}),
    tokenSource,
    credentialPath: input.llm.path,
  };
}

export function appDir(): string {
  // 测试/冒烟用：把应用私有目录指到临时目录，避免写用户真实配置（正常启动不设这个变量）
  const override = process.env['SCENARIO_APP_DIR'];
  if (typeof override === 'string' && override.trim().length > 0) return override.trim();
  return path.join(homedir(), APP_DIR_NAME);
}

/**
 * 改名迁移（R1）：`~/.scenariodesk` → `~/.fangcun`。
 * 🔴 复制而不是移动：旧目录保留一个版本周期，出问题可回退。
 * 只在启动时调一次；已存在新目录则跳过。
 */
export function migrateLegacyAppDir(): { migrated: boolean; from: string; to: string } {
  const override = process.env['SCENARIO_APP_DIR'];
  if (typeof override === 'string' && override.trim().length > 0) {
    return { migrated: false, from: '', to: override.trim() };
  }
  const from = path.join(homedir(), LEGACY_APP_DIR_NAME);
  const to = path.join(homedir(), APP_DIR_NAME);
  if (existsSync(to) || !existsSync(from)) return { migrated: false, from, to };
  try {
    cpSync(from, to, { recursive: true, force: false, errorOnExist: false });
    writeFileSync(path.join(to, '.migrated-from'), `${from}\n${new Date().toISOString()}\n`, 'utf-8');
    return { migrated: true, from, to };
  } catch {
    return { migrated: false, from, to };
  }
}

/** 读配置里的工作区根 + 其 manifest 的某个目录（同步，供 artifactsDir / writeRoots 用） */
export function workspaceSubdirSync(key: string): string | null {
  const root = readConfigFileLike()['workspaceRoot'];
  if (typeof root !== 'string' || root.trim().length === 0) return null;
  for (const spaceName of ['方寸空间', 'Fangcun Space']) {
    const manifestFile = path.join(root, spaceName, '.fangcun', 'workspace.json');
    try {
      const manifest = JSON.parse(readFileSync(manifestFile, 'utf-8')) as { spaceRoot?: unknown; paths?: Record<string, unknown> };
      const sub = manifest.paths?.[key];
      if (typeof manifest.spaceRoot === 'string' && typeof sub === 'string') {
        return path.join(manifest.spaceRoot, sub);
      }
    } catch {
      // 继续试另一种语言的目录名
    }
  }
  return null;
}

function workspaceArtifactsDir(): string | null {
  return workspaceSubdirSync('creations');
}

function readConfigFileLike(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), 'utf-8')) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function configPath(): string {
  return path.join(appDir(), 'config.json');
}

export function auditPath(): string {
  return path.join(appDir(), 'audit', 'audit.jsonl');
}

/** 本地索引库（SQLite，node:sqlite 打开）—— 与审计分开，删索引不影响审计留痕 */
export function indexPath(): string {
  return path.join(appDir(), 'index', 'scenariodesk.db');
}

/** 产物目录：有工作区时是 `<space>/30-创作与产物`，否则回落到客户端私有目录（首启未选空间） */
export function artifactsDir(): string {
  return workspaceArtifactsDir() ?? path.join(appDir(), 'artifacts');
}

export function defaultQuoteBin(): string {
  return path.join(homedir(), '.local', 'bin', 'westock');
}

/**
 * 配置读取顺序：环境变量 > ~/.scenariodesk/config.json > 开发期默认。
 * 配置文件缺失/不可读一律回退默认而不报错（开发期最常见的就是"还没配"）。
 *
 * 🔴 token 走系统 Keychain 属 M1（6-M0 §2 D6 相关项）：当前无 keytar 依赖，先用配置文件 + 环境变量，
 *    因此 README 明确要求 config.json 权限 600 且不得入库。
 */
export function loadConfig(): AppConfig {
  const envBase = process.env['AI_AGENT_BASE_URL'];
  const envToken = process.env['AI_AGENT_TOKEN'];

  let fileCfg: Partial<AppConfig> = {};
  try {
    fileCfg = JSON.parse(readFileSync(configPath(), 'utf-8')) as Partial<AppConfig>;
  } catch {
    // 不存在 / 不可读 / 非法 JSON → 走默认，不阻断起窗（起窗优先于配置完整）
  }

  const roots = Array.isArray(fileCfg.allowedRoots) ? fileCfg.allowedRoots.filter((r) => typeof r === 'string') : [];
  const indexRoots = Array.isArray(fileCfg.indexRoots)
    ? fileCfg.indexRoots.filter((r) => typeof r === 'string' && r.trim().length > 0)
    : [];
  const writeRoots = Array.isArray(fileCfg.writeRoots)
    ? fileCfg.writeRoots.filter((r) => typeof r === 'string' && r.trim().length > 0)
    : [];

  const credentialMode: CredentialMode = fileCfg.credentialMode === 'own' ? 'own' : 'platform';
  const trialQuotaRaw = typeof fileCfg.trialQuotaTokens === 'number' ? fileCfg.trialQuotaTokens : DEFAULT_TRIAL_QUOTA;
  const trialQuotaTokens = Math.min(Math.max(Math.floor(trialQuotaRaw), 10_000), 50_000_000);

  const llm = readLlmEnvFile();
  const channel = resolveChannel({
    mode: credentialMode,
    env: {
      ...(envToken ? { token: envToken } : {}),
      ...(envBase ? { baseUrl: envBase } : {}),
      ...(process.env['AI_MODEL'] ? { model: process.env['AI_MODEL'] } : {}),
      ...(process.env['AI_MODEL_PROVIDER'] ? { provider: process.env['AI_MODEL_PROVIDER'] } : {}),
    },
    llm,
    file: {
      ...(typeof fileCfg.token === 'string' ? { token: fileCfg.token } : {}),
      ...(typeof fileCfg.baseUrl === 'string' ? { baseUrl: fileCfg.baseUrl } : {}),
      ...(typeof fileCfg.model === 'string' ? { model: fileCfg.model } : {}),
      ...(typeof fileCfg.evalModel === 'string' ? { evalModel: fileCfg.evalModel } : {}),
      ...(typeof fileCfg.provider === 'string' ? { provider: fileCfg.provider } : {}),
    },
  });

  const indexWatch = fileCfg.indexWatch !== false;
  const reconcileRaw = Number(fileCfg.indexReconcileMinutes);
  const indexReconcileMinutes = Number.isFinite(reconcileRaw) ? Math.min(Math.max(Math.floor(reconcileRaw), 1), 120) : 10;
  const workspaceRoot = typeof fileCfg.workspaceRoot === 'string' && fileCfg.workspaceRoot.trim() ? fileCfg.workspaceRoot : undefined;
  const workspaceName = typeof fileCfg.workspaceName === 'string' ? fileCfg.workspaceName : undefined;
  const workspaceId = typeof fileCfg.workspaceId === 'string' ? fileCfg.workspaceId : undefined;
  const locale: WorkspaceLocale = fileCfg.locale === 'en-US' ? 'en-US' : 'zh-CN';

  const quoteRaw = process.env['SCENARIO_QUOTE_PROVIDER'] ?? fileCfg.quoteProvider ?? 'auto';
  const quoteProvider: QuoteProvider =
    quoteRaw === 'gtimg' || quoteRaw === 'westock' ? quoteRaw : 'auto';

  return {
    provider: channel.provider,
    // gateway 统一入口在 6000（6010 是 ai-agent 直连端口，只有排障时才该指过去）
    baseUrl: channel.baseUrl,
    token: channel.token,
    ...(channel.model ? { model: channel.model } : {}),
    ...(typeof channel.evalModel === 'string' && channel.evalModel.trim()
      ? { evalModel: channel.evalModel.trim() }
      : {}),
    tokenSource: channel.tokenSource,
    credentialPath: channel.credentialPath,
    credentialMode,
    trialQuotaTokens,
    packId: fileCfg.packId ?? 'stock-research',
    // 工作区始终可读（文件树/openPath）；其余沿用用户显式白名单（默认 home）
    allowedRoots: [...new Set([...(roots.length > 0 ? roots : [homedir()]), ...(workspaceRoot ? [workspaceRoot] : [])])],
    // 未显式配索引目录时，默认索引工作区（空间信息处理的锚）
    indexRoots: indexRoots.length > 0 ? indexRoots : workspaceRoot ? [workspaceRoot] : [],
    indexWatch,
    indexReconcileMinutes,
    ...(workspaceRoot ? { workspaceRoot } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(workspaceName ? { workspaceName } : {}),
    locale,
    // 可写目录永远是「artifact 目录 + 用户显式加白」，配置文件不能把 artifact 目录删掉
    writeRoots: [
      ...new Set([
        artifactsDir(),
        // 工作区内的普通文档允许人编辑/应用提议（AI 仍只能提议，写由用户点击触发）
        ...(workspaceRoot ? [workspaceRoot] : []),
        ...writeRoots,
      ]),
    ],
    quoteProvider,
    quoteBin: process.env['SCENARIO_WESTOCK_BIN'] ?? fileCfg.quoteBin ?? defaultQuoteBin(),
  };
}

export interface ConfigPatch {
  credentialMode?: CredentialMode;
  /** 自己 Key 模式下的 token（明文存本机 config.json，权限 600；空字符串表示清除） */
  token?: string;
  baseUrl?: string;
  model?: string;
  /** 评测出题模型覆盖（空字符串 = 清除） */
  evalModel?: string;
  provider?: ModelProvider;
  trialQuotaTokens?: number;
  indexRoots?: string[];
  workspaceRoot?: string;
  workspaceId?: string;
  workspaceName?: string;
  locale?: WorkspaceLocale;
}

function readConfigFile(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), 'utf-8')) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * 写配置（只合并白名单字段，**不允许**改 writeRoots 这类安全边界）。
 * 🔴 权限固定 600：own 模式会在这里落明文 token，README 与设置页都明说。
 */
export function saveConfig(patch: ConfigPatch): { ok: true; path: string } {
  const current = readConfigFile();
  const next: Record<string, unknown> = { ...current };
  const put = (key: string, value: unknown): void => {
    if (value === undefined) return;
    next[key] = value;
  };
  put('credentialMode', patch.credentialMode);
  put('baseUrl', patch.baseUrl);
  put('model', patch.model);
  if (patch.evalModel !== undefined) {
    if (patch.evalModel.trim().length > 0) next['evalModel'] = patch.evalModel.trim();
    else delete next['evalModel'];
  }
  put('provider', patch.provider);
  put('trialQuotaTokens', patch.trialQuotaTokens);
  put('indexRoots', patch.indexRoots);
  put('workspaceRoot', patch.workspaceRoot);
  put('workspaceId', patch.workspaceId);
  put('workspaceName', patch.workspaceName);
  put('locale', patch.locale);
  if (patch.token !== undefined) {
    if (patch.token.trim().length > 0) next['token'] = patch.token.trim();
    else delete next['token'];
  }
  mkdirSync(appDir(), { recursive: true });
  const file = configPath();
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // 权限改不动不阻断：至少保证写入成功，设置页会提示路径
  }
  return { ok: true, path: file };
}

/** 设置页看到的面（**永不回传 token 值**，只回 hasToken 与来源） */
export interface PublicSettings {
  credentialMode: CredentialMode;
  provider: ModelProvider;
  baseUrl: string;
  model: string;
  /** 评测出题模型（空 = 沿用 model） */
  evalModel: string;
  hasToken: boolean;
  tokenSource: TokenSource;
  credentialPath: string;
  configPath: string;
  trialQuotaTokens: number;
  indexRoots: string[];
  artifactsDir: string;
  indexPath: string;
}

export function publicSettings(cfg: AppConfig): PublicSettings {
  return {
    credentialMode: cfg.credentialMode,
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    model: cfg.model ?? '',
    evalModel: cfg.evalModel ?? '',
    hasToken: cfg.token.length > 0,
    tokenSource: cfg.tokenSource,
    credentialPath: cfg.credentialPath,
    configPath: configPath(),
    trialQuotaTokens: cfg.trialQuotaTokens,
    indexRoots: cfg.indexRoots,
    artifactsDir: artifactsDir(),
    indexPath: indexPath(),
  };
}

/** gateway 通道运行地址 = 基址 + /api/ai-agent/agent/run（与 web_system 网关一致） */
export function agentRunUrl(cfg: AppConfig): string {
  return `${cfg.baseUrl.replace(/\/$/, '')}/api/ai-agent/agent/run`;
}

/** openai 兼容通道地址 = 基址 + /chat/completions（基址已含 /v1） */
export function chatCompletionsUrl(cfg: AppConfig): string {
  return `${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`;
}
