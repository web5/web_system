import { readFileSync } from 'node:fs';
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
export const APP_DIR_NAME = '.scenariodesk';

export interface AppConfig {
  /** 通道提供方 */
  provider: ModelProvider;
  /** 基址（gateway = 网关根；openai = 形如 https://xxx/v1） */
  baseUrl: string;
  /** 模型通道 token（U4：运行期读，不入库、不写进代码） */
  token: string;
  model?: string;
  /** 当前场景包 id */
  packId: string;
  /** file.read 等本地工具的路径白名单，默认仅 home（D-17：越界需用户显式加白） */
  allowedRoots: string[];
  /** 声明要建索引的目录（05 §5.1 的「用户只答是/否」在 M1，V1 先显式声明） */
  indexRoots: string[];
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
}

export type QuoteProvider = 'auto' | 'gtimg' | 'westock';

export function appDir(): string {
  return path.join(homedir(), APP_DIR_NAME);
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

/** 产物目录（V1 唯一默认可写目录，F5 写白名单的基线） */
export function artifactsDir(): string {
  return path.join(appDir(), 'artifacts');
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

  const providerRaw = process.env['AI_MODEL_PROVIDER'] ?? fileCfg.provider ?? 'gateway';
  const provider: ModelProvider = providerRaw === 'openai' ? 'openai' : 'gateway';

  const quoteRaw = process.env['SCENARIO_QUOTE_PROVIDER'] ?? fileCfg.quoteProvider ?? 'auto';
  const quoteProvider: QuoteProvider =
    quoteRaw === 'gtimg' || quoteRaw === 'westock' ? quoteRaw : 'auto';

  return {
    provider,
    // gateway 统一入口在 6000（6010 是 ai-agent 直连端口，只有排障时才该指过去）
    baseUrl: envBase ?? fileCfg.baseUrl ?? 'http://localhost:6000',
    token: envToken ?? fileCfg.token ?? '',
    ...(process.env['AI_MODEL'] ?? fileCfg.model
      ? { model: process.env['AI_MODEL'] ?? fileCfg.model }
      : {}),
    packId: fileCfg.packId ?? 'stock-research',
    allowedRoots: roots.length > 0 ? roots : [homedir()],
    indexRoots,
    // 可写目录永远是「artifact 目录 + 用户显式加白」，配置文件不能把 artifact 目录删掉
    writeRoots: [...new Set([artifactsDir(), ...writeRoots])],
    quoteProvider,
    quoteBin: process.env['SCENARIO_WESTOCK_BIN'] ?? fileCfg.quoteBin ?? defaultQuoteBin(),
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
