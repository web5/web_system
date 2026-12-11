// 「/read 后面这一整段」→（路径, 尾随指令）的候选拆分。
//
// 为什么需要：用户真实输入是 `/read /Users/x/电梯里的第_13_层-成本核算 (1).md 分析下这个文件`，
// 路径自带空格、后面还跟着一句人话。按第一个空格切会把路径切碎，按整段当路径又会把指令吃进去。
// 做法：给出「从长到短」的前缀候选，由调用方**按文件是否真实存在**挑第一个（存在性只有主进程能验）。
// 纯字符串逻辑，可单测。

export interface PathCandidate {
  /** 候选路径（可能带空格） */
  path: string;
  /** 该候选被选中时，剩下的尾随指令 */
  tail: string;
}

/**
 * 产生候选，顺序即优先级：
 *   0) 若整段以引号包裹 → 引号内为路径，引号后为 tail
 *   1) 整段当一个路径（无 tail）
 *   2) 从长到短的前缀（按空白切 token），余下为 tail
 */
export function pathCandidates(remainder: string): PathCandidate[] {
  const text = remainder.trim();
  if (text.length === 0) return [];

  const out: PathCandidate[] = [];

  const quoted = /^["'“「『]([\s\S]*?)["'”」』]\s*([\s\S]*)$/.exec(text);
  if (quoted && quoted[1].trim().length > 0) {
    out.push({ path: quoted[1].trim(), tail: quoted[2].trim() });
  }

  // 整段（含被引号包住却没闭合的输入，交给存在性去判）
  out.push({ path: text, tail: '' });

  const tokens = text.split(/\s+/);
  for (let n = tokens.length - 1; n >= 1; n--) {
    out.push({ path: tokens.slice(0, n).join(' '), tail: tokens.slice(n).join(' ') });
  }

  // 去重（引号候选可能与整段相同）
  const seen = new Set<string>();
  return out.filter((c) => {
    const key = `${c.path}\u0000${c.tail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
