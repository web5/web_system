// 产物补丁（纯函数）—— 模型只能「提议」，这里是应用前最后一道校验。
//
// 🔴 只做单段精确替换，且必须全文唯一：find 出现 0 次（稿子变了）或多次（歧义）
//    都拒绝。find 太短（<8 字）也拒绝，避免「把 1 换成 2」这种误伤。

export interface ArtifactEdit {
  find: string;
  replace: string;
}

export type ArtifactPatch = ArtifactEdit;

export type PatchResult =
  | { ok: true; content: string }
  | { ok: false; error: string };

export const MIN_FIND_CHARS = 8;

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    count += 1;
    from = at + needle.length;
  }
  return count;
}

export const MAX_EDITS = 20;

/**
 * 多段补丁：按顺序在「上一处已改过」的文本上继续匹配；任一处失败则整体放弃（不写半截）。
 */
export function applyArtifactPatches(text: string, edits: ArtifactEdit[]): PatchResult {
  if (!Array.isArray(edits) || edits.length === 0) return { ok: false, error: '没有要改的内容' };
  if (edits.length > MAX_EDITS) return { ok: false, error: `一次最多 ${MAX_EDITS} 处修改（收到 ${edits.length}）` };
  let content = text;
  for (let i = 0; i < edits.length; i += 1) {
    const res = applyArtifactPatch(content, edits[i] as ArtifactEdit);
    if (!res.ok) return { ok: false, error: `第 ${i + 1} 处：${res.error}` };
    content = res.content;
  }
  return { ok: true, content };
}

export function applyArtifactPatch(text: string, patch: ArtifactPatch): PatchResult {
  const find = String(patch.find ?? '');
  const replace = String(patch.replace ?? '');
  if (find.trim().length === 0) return { ok: false, error: 'find 为空，拒绝应用' };
  if (find.length < MIN_FIND_CHARS) {
    return { ok: false, error: `find 太短（${find.length} 字，至少 ${MIN_FIND_CHARS} 字），拒绝应用` };
  }
  const count = countOccurrences(text, find);
  if (count === 0) return { ok: false, error: '稿子里找不到这段原文（可能已被修改），请重新生成提议' };
  if (count > 1) return { ok: false, error: `这段原文出现 ${count} 次，无法确定改哪一处；请给更长的上下文` };
  const at = text.indexOf(find);
  return { ok: true, content: `${text.slice(0, at)}${replace}${text.slice(at + find.length)}` };
}
