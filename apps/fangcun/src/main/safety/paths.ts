import { homedir } from 'node:os';
import path from 'node:path';

/**
 * 路径安全策略的唯一真源（D-17 敏感目录自动排除）。
 * 读文件（file.read）、建索引（kb.index）、写产物（doc:save / F5 白名单）全部走这里，
 * 避免「每处各写一份黑名单」然后慢慢漂移。
 */

/** 敏感目录：凭证 / 私钥 / 浏览器凭据 / 系统钥匙串 */
export const SENSITIVE_DIRS = [
  '/.ssh',
  '/.aws',
  '/.gnupg',
  '/.config/gh',
  '/Library/Keychains',
  '/.docker',
  '/.kube',
  '/.netrc',
];

export const SENSITIVE_NAMES = new Set([
  '.env',
  '.env.local',
  '.env.development',
  '.env.production',
  '.netrc',
  '.git-credentials',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'credentials',
  'credentials.json',
  'known_hosts',
]);

/** 索引/扫描时整目录跳过的名字（系统目录、依赖、缓存、构建产物、回收站） */
export const EXCLUDED_DIR_NAMES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.pnpm',
  '.pnpm-store',
  '.yarn',
  '.npm',
  '.cache',
  '.Trash',
  'Library',
  'Applications',
  'System',
  'private',
  'dist',
  'out',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.gradle',
  '.idea',
  'DerivedData',
  '.dsh',
  '.workbuddy',
  '.codebuddy',
]);

/** 认为是「可读文本」的扩展名（V1 不做 docx/pdf/xlsx 抽取，只记元数据） */
export const TEXT_EXTENSIONS = new Set([
  'md',
  'markdown',
  'mdx',
  'txt',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'log',
  'yaml',
  'yml',
  'xml',
  'html',
  'htm',
  'sql',
  'ts',
  'tsx',
  'js',
  'mjs',
  'cjs',
  'vue',
  'py',
  'sh',
]);

/** 知道格式但这版还不抽取正文的类型：记元数据 + text_status=unsupported */
export const PENDING_EXTENSIONS = new Set(['docx', 'doc', 'pdf', 'xlsx', 'xls', 'pptx', 'ppt']);

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return path.join(homedir(), p.slice(2));
  return p;
}

export function isSensitivePath(absPath: string): boolean {
  const normalized = absPath.replace(/\\/g, '/');
  if (SENSITIVE_DIRS.some((dir) => normalized.includes(`${dir}/`) || normalized.endsWith(dir))) return true;
  return SENSITIVE_NAMES.has(path.basename(normalized).toLowerCase());
}

export function isInsideRoots(absPath: string, roots: string[]): boolean {
  const target = path.resolve(absPath);
  return roots.some((root) => {
    const base = path.resolve(expandHome(root));
    return target === base || target.startsWith(base + path.sep);
  });
}

/** 目录名是否属于「不要进去」的那一类 */
export function isExcludedDirName(name: string): boolean {
  if (EXCLUDED_DIR_NAMES.has(name)) return true;
  // 一律不碰隐藏目录（.obsidian 之类的编辑器元数据也一样），避免索引噪音与权限报错
  return name.startsWith('.');
}

export function extOf(filePath: string): string {
  return path.extname(filePath).replace(/^\./, '').toLowerCase();
}

/** 归一化到绝对路径（~ 展开 + resolve），供比较与审计使用 */
export function normalizePath(p: string): string {
  return path.resolve(expandHome(p));
}
