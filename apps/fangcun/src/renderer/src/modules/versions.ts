/**
 * 版本索引（spec fangcun-writing-mode FR-7 / A-21「保存即版本」）。
 *
 * 存哪：`<bundle>/.versions/v{n}.md` + `index.json`。
 *   - 放在 bundle 内的隐藏目录：不进空间树、不进索引（隐藏目录一律跳过），但跟着产物一起备份；
 *   - 只有**手动保存**产生版本；自动保存不产生（否则 5 秒一条，必膨胀）；
 *   - 版本不可变：回滚 = 读旧版本 → 再保存产生新版本（source=restore），不改历史。
 */

export type VersionSource = 'manual' | 'ai' | 'restore';

export interface VersionEntry {
  v: number;
  at: string;
  source: VersionSource;
  summary: string;
  file: string;
}

export interface VersionIndex {
  kind: 'fangcun.versions';
  version: 1;
  items: VersionEntry[];
}

/** 版本上限：超过就丢最旧的（只丢索引行，文件不动，避免误删用户内容） */
export const MAX_VERSIONS = 200;

export function versionsDirOf(bundlePath: string): string {
  return `${bundlePath.replace(/\/+$/, '')}/.versions`;
}

export function versionFileName(v: number): string {
  return `v${v}.md`;
}

export function emptyIndex(): VersionIndex {
  return { kind: 'fangcun.versions', version: 1, items: [] };
}

export function nextVersion(items: VersionEntry[]): number {
  let max = 0;
  for (const it of items) if (Number.isFinite(it.v) && it.v > max) max = it.v;
  return max + 1;
}

/** 追加一条；超过上限时丢最旧的索引行（文件保留） */
export function appendVersion(
  index: VersionIndex,
  input: { at: string; source: VersionSource; summary: string },
): { index: VersionIndex; entry: VersionEntry } {
  const v = nextVersion(index.items);
  const entry: VersionEntry = {
    v,
    at: input.at,
    source: input.source,
    summary: input.summary.slice(0, 120),
    file: versionFileName(v),
  };
  const items = [...index.items, entry];
  const trimmed = items.length > MAX_VERSIONS ? items.slice(items.length - MAX_VERSIONS) : items;
  return { index: { ...index, items: trimmed }, entry };
}

/** 容错解析：坏 JSON / 缺字段 / 旧格式都退化成空索引，绝不抛错打断打开产物 */
export function parseVersionIndex(text: string): VersionIndex {
  try {
    const raw = JSON.parse(text) as unknown;
    if (typeof raw !== 'object' || raw === null) return emptyIndex();
    const items = Array.isArray((raw as { items?: unknown }).items) ? (raw as { items: unknown[] }).items : [];
    const parsed: VersionEntry[] = [];
    for (const it of items) {
      if (typeof it !== 'object' || it === null) continue;
      const o = it as Record<string, unknown>;
      const v = Number(o['v']);
      if (!Number.isFinite(v) || v <= 0) continue;
      const source: VersionSource =
        o['source'] === 'ai' || o['source'] === 'restore' ? (o['source'] as VersionSource) : 'manual';
      parsed.push({
        v,
        at: typeof o['at'] === 'string' ? o['at'] : '',
        source,
        summary: typeof o['summary'] === 'string' ? o['summary'] : '',
        file: typeof o['file'] === 'string' ? o['file'] : versionFileName(v),
      });
    }
    return { kind: 'fangcun.versions', version: 1, items: parsed.sort((a, b) => a.v - b.v) };
  } catch {
    return emptyIndex();
  }
}

export function sourceLabel(source: VersionSource): string {
  if (source === 'ai') return 'AI 改写';
  if (source === 'restore') return '回滚';
  return '手动保存';
}
