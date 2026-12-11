/**
 * 改动刻度的定位计算（spec fangcun-writing-mode FR-4/FR-8）。
 *
 * 纯函数：输入「改动集合 + 每处状态 + 文档顶层块文本」，输出刻度（百分比位置 + 同段合并）。
 * 为什么不按像素存：字体/窗口/表格高度一变，像素就错；按「块序号 + 块内比例」重算才稳。
 */

export type EditStatus = 'pending' | 'accepted' | 'rejected' | 'stale';

export interface EditLike {
  find: string;
  replace: string;
}

export interface ChangeMarker {
  /** 稳定 key：第一处改动的序号（同段合并后仍可追溯） */
  key: string;
  /** 文档顶层块序号（段落/标题/表格各算一块） */
  paraIndex: number;
  /** 块内比例 0–1 */
  ratio: number;
  /** 纵向位置百分比 0–100 */
  top: number;
  /** 该刻度代表的改动序号（同段合并时为多枚） */
  indices: number[];
  count: number;
  status: EditStatus;
  /** 悬停/读屏用的说明 */
  label: string;
}

/** 超过这个数就降级为「整篇替换」（spec FR-8） */
export const MAX_GRANULAR_EDITS = 40;

function statusWeight(status: EditStatus): number {
  // 合并时以「最需要处理」的状态展示：pending 优先，其次 stale，再 accepted，最后 rejected
  if (status === 'pending') return 3;
  if (status === 'stale') return 2;
  if (status === 'accepted') return 1;
  return 0;
}

function dominant(states: EditStatus[]): EditStatus {
  return states.reduce<EditStatus>((acc, s) => (statusWeight(s) > statusWeight(acc) ? s : acc), 'rejected');
}

function labelOf(status: EditStatus, count: number): string {
  const what = count > 1 ? `${count} 处改动` : '1 处改动';
  if (status === 'stale') return `${what} · 定位失效（原文已变）`;
  if (status === 'accepted') return `${what} · 已接受`;
  if (status === 'rejected') return `${what} · 已拒绝`;
  return what;
}

export function computeChangeMarkers(
  edits: EditLike[],
  states: EditStatus[],
  blocks: string[],
): ChangeMarker[] {
  const total = Math.max(blocks.length, 1);
  const groups = new Map<number, { indices: number[]; statuses: EditStatus[]; ratios: number[] }>();

  edits.forEach((edit, index) => {
    const state = states[index] ?? 'pending';
    let paraIndex = -1;
    let ratio = 0;
    for (let i = 0; i < blocks.length; i += 1) {
      const at = blocks[i]?.indexOf(edit.find) ?? -1;
      if (at >= 0) {
        paraIndex = i;
        ratio = blocks[i].length > 0 ? at / blocks[i].length : 0;
        break;
      }
    }
    // 找不到原文 → 定位失效；仍然挂在第 0 块上，保证用户看得见「有 1 处没对上」
    const effective: EditStatus = paraIndex < 0 ? 'stale' : state;
    const key = paraIndex < 0 ? 0 : paraIndex;
    const group = groups.get(key) ?? { indices: [], statuses: [], ratios: [] };
    group.indices.push(index);
    group.statuses.push(effective);
    group.ratios.push(ratio);
    groups.set(key, group);
  });

  const markers: ChangeMarker[] = [];
  for (const [paraIndex, group] of groups) {
    const status = dominant(group.statuses);
    const ratio = group.ratios[0] ?? 0;
    const top = Math.min(99.5, Math.max(0.5, ((paraIndex + ratio) / total) * 100));
    markers.push({
      key: String(group.indices[0]),
      paraIndex,
      ratio,
      top,
      indices: group.indices.slice(),
      count: group.indices.length,
      status,
      label: labelOf(status, group.indices.length),
    });
  }
  return markers.sort((a, b) => a.paraIndex - b.paraIndex);
}

/** 是否该降级为「整篇替换」 */
export function shouldDegrade(edits: EditLike[], blocks: string[]): boolean {
  if (edits.length > MAX_GRANULAR_EDITS) return true;
  // 整篇被替换：所有改动覆盖率达到全文 80% 以上
  const totalChars = blocks.join('').length;
  if (totalChars === 0) return true;
  const touched = edits.reduce((n, e) => n + e.find.length, 0);
  return touched / totalChars > 0.8;
}
