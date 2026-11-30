/**
 * 模型清单覆盖判据（纯函数，无 DB、无网络、无 Nest 依赖）。
 *
 * 为什么单独抽出来：模型清单有三级兜底（DB 字典 → `TOKENHUB_MODELS` → 代码内置），
 * 每一级各自「看起来都对」，但**没有任何一处同时看到「当前生效清单」和「agent 引用的
 * model」**。2026-11 那次就是第 2 级只配了 2 项、缺 `deepseek-v4-flash`，全部 agent
 * 引用 flash，运行期静默回退 hy3，59 小时 111 次拉取失败只留下一句像「agent 配错了」
 * 的 WARN。判据必须是纯的：这样它可以脱离 DB/网络单测，也能被任意调用方复用
 * （当前调用点见 `agent-def-sync.service.ts` 的 `assertCatalogCoverage`）。
 */

/**
 * 返回「被引用、但当前生效清单里没有」的 model 列表（缺失清单）。
 *
 * 判定口径（刻意如此，不要放宽）：
 * - **逐字比较**：`ClientRegistry` 以 modelId 为 key 精确查找，大小写/连字符不同
 *   就是查不到 → 运行期静默回退 hy3。所以差异要报，不算误报。
 * - 两侧都先 `trim`，空串/纯空白/null/undefined 一律忽略（字典与 .env 都容易留脏值）。
 * - 结果按「首次引用顺序」去重，一次缺口只报一次，日志可比对。
 *
 * @param effectiveModels 当前生效的模型 id 清单（来自注册表 / 目录状态）
 * @param referencedModels agent 定义里引用的 model id（可含重复）
 * @returns 缺失的 model id 列表，按首次出现顺序；没有缺口时返回 `[]`
 */
export function diffUncoveredModels(
  effectiveModels: readonly string[] | null | undefined,
  referencedModels: readonly string[] | null | undefined,
): string[] {
  const covered = new Set<string>();
  for (const raw of effectiveModels ?? []) {
    const id = normalizeModelId(raw);
    if (id) covered.add(id);
  }

  const missing: string[] = [];
  const reported = new Set<string>();
  for (const raw of referencedModels ?? []) {
    const id = normalizeModelId(raw);
    if (!id || covered.has(id) || reported.has(id)) continue;
    reported.add(id);
    missing.push(id);
  }
  return missing;
}

/** 归一化：仅 trim 与丢弃空值，不改变大小写（逐字匹配语义见上） */
function normalizeModelId(raw: unknown): string {
  if (raw == null) return '';
  return String(raw).trim();
}
