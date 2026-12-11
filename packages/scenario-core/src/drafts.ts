// 多稿（纯 TS）—— 一个 bundle 里允许多个 `04-article/draft-vN.md`。
//
// 为什么 V1 只落单稿、现在要补多稿：真写一篇时用户会「先留一版，再大改一版」，单稿等于
// 逼人手动复制文件；而写作链的价值恰恰在「可回退」。所以：
//   - 稿号只增不减：`draft-v1.md` → `draft-v2.md`，永不覆盖既有稿；
//   - 新稿默认「从当前稿复制」，manifest 里记下它从哪一版来（`seeded_from`），
//     免得事后分不清 v3 是重写还是续写；
//   - 🔴 不删旧稿：删稿是人的决定，工具只负责给出可回退的历史。

export const ARTICLE_DIR = '04-article';

/** `draft-v3.md` → 3；不是该形状返回 null（`notes.md` 之类不该被当成稿）。也接受带目录的路径 */
export function parseDraftVersion(fileName: string): number | null {
  const base = String(fileName ?? '').trim().split('/').pop() ?? '';
  const m = /^draft-v(\d+)\.md$/i.exec(base);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isInteger(v) && v > 0 ? v : null;
}

export function draftFileName(version: number): string {
  if (!Number.isInteger(version) || version < 1) throw new Error(`稿号必须是正整数：${version}`);
  return `draft-v${version}.md`;
}

/** 已有稿号（升序、去重），非稿文件忽略 */
export function listDraftVersions(fileNames: string[]): number[] {
  const set = new Set<number>();
  for (const name of fileNames) {
    const v = parseDraftVersion(name.split('/').pop() ?? name);
    if (v !== null) set.add(v);
  }
  return [...set].sort((a, b) => a - b);
}

/** 下一版稿号：没有稿时是 1；有 v1/v3 时是 4（**不补空号**，避免 v2 这个洞被人误解成"丢了一稿"） */
export function nextDraftVersion(fileNames: string[]): number {
  const versions = listDraftVersions(fileNames);
  return versions.length === 0 ? 1 : versions[versions.length - 1] + 1;
}

/** 稿在 bundle 内的相对路径（POSIX 分隔符，manifest 里不写平台相关的 `\`） */
export function draftRelativePath(version: number): string {
  return `${ARTICLE_DIR}/${draftFileName(version)}`;
}

export interface DraftRevision {
  /** 相对路径：`04-article/draft-v2.md` */
  file: string;
  created_at: string;
  /** 从哪一版复制来的（v1 没有来源） */
  seeded_from?: string;
}

/** 从 manifest 的 `files` 里挑出稿的相对路径（升序） */
export function manifestDraftFiles(files: string[]): string[] {
  return (files ?? [])
    .filter((f) => parseDraftVersion(f.split('/').pop() ?? f) !== null)
    .sort((a, b) => (parseDraftVersion(a.split('/').pop() ?? a) ?? 0) - (parseDraftVersion(b.split('/').pop() ?? b) ?? 0));
}

export interface DraftManifestLike {
  files: string[];
  revisions?: DraftRevision[];
  [key: string]: unknown;
}

/**
 * 把新稿登记进 manifest（**不改原对象**，返回新对象）。
 * 幂等：同一份文件重复登记不会产生两条 revisions。
 */
export function applyDraftToManifest<T extends DraftManifestLike>(
  manifest: T,
  relativeFile: string,
  createdAt: string,
  seededFrom?: string,
): T {
  const files = Array.isArray(manifest.files) ? [...manifest.files] : [];
  if (!files.includes(relativeFile)) files.push(relativeFile);
  const revisions = Array.isArray(manifest.revisions) ? [...manifest.revisions] : [];
  if (!revisions.some((r) => r.file === relativeFile)) {
    revisions.push({
      file: relativeFile,
      created_at: createdAt,
      ...(seededFrom && seededFrom !== relativeFile ? { seeded_from: seededFrom } : {}),
    });
  }
  return { ...manifest, files, revisions };
}

/** 状态栏/命令行用的一行说明 */
export function formatDraftLine(versions: number[], current?: number): string {
  if (versions.length === 0) return '还没有稿';
  const list = versions.map((v) => `v${v}${v === current ? '(当前)' : ''}`).join(' / ');
  return `${versions.length} 稿：${list}`;
}
