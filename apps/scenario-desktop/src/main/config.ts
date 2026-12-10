import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** 应用私有目录：配置 / 审计 / 索引都在这下面（与原型 ~/.agentartifact 区分开） */
export const APP_DIR_NAME = '.scenariodesk';

export interface AppConfig {
  /** ai-agent 网关基址（U3：运行时注入，不硬编码进包） */
  baseUrl: string;
  /** 模型通道 token（U4：运行期读，不入库、不写进代码） */
  token: string;
  model?: string;
  /** 当前场景包 id */
  packId: string;
  /** file.read 等本地工具的路径白名单，默认仅 home（D-17：越界需用户显式加白） */
  allowedRoots: string[];
}

export function appDir(): string {
  return path.join(homedir(), APP_DIR_NAME);
}

export function configPath(): string {
  return path.join(appDir(), 'config.json');
}

export function auditPath(): string {
  return path.join(appDir(), 'audit', 'audit.jsonl');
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

  return {
    baseUrl: envBase ?? fileCfg.baseUrl ?? 'http://localhost:6010',
    token: envToken ?? fileCfg.token ?? '',
    ...(fileCfg.model ? { model: fileCfg.model } : {}),
    packId: fileCfg.packId ?? 'stock-research',
    allowedRoots: roots.length > 0 ? roots : [homedir()],
  };
}

/** ai-agent 运行地址 = 基址 + /api/ai-agent/agent/run（与 web_system 网关一致） */
export function agentRunUrl(cfg: AppConfig): string {
  return `${cfg.baseUrl.replace(/\/$/, '')}/api/ai-agent/agent/run`;
}
