/**
 * 按住说话的手势判定（**唯一实现**）· B1 弧带手势（2026-12-11）
 *
 * 为什么单独一个文件、而不是塞进 `services/asr.ts`：
 *   ① `asr.ts` 是**模块级单例**（recorder / pendingResolve 共享，onStop 只绑一次），
 *      往里加东西会让「录音生命周期」和「手势判定」两件事纠缠在一起；
 *   ② 更要紧的是**测试面**：`tests/ledger-*.test.ts` 对 `../services/asr` 用的是
 *      **部分形状 mock**（只给 startAsr/releaseAsr/... 六个函数）。页面一旦从这里以外的
 *      新名字 import asr，mock 缺口就会让整组用例炸（2026-12-11 已在 `services/auth` 上踩过一次）。
 *      本文件是**纯函数 + 常量**，没有任何 wx API、没有单例状态，mock 不 mock 都不影响。
 *
 * 为什么 ledger 与 chat 必须引用同一份：
 *   两页共用 `services/asr.ts` 同一台录音器、同一个 `cancelAsr()`。手势只在页面层判，
 *   若两页各写一套阈值，就会出现「同一次按住、在账本里要横移 56px、在对话里要上滑 60px」——
 *   用户学一次学不会，属产品级缺陷。故阈值与判定函数**只此一处**。
 *
 * 语义（原型 `P:592-599` 逐字 + `P:1539-1598` 的 barSetDx / recSlideEnd）：
 *   · 横移向左 ≥ CANCEL_DX ⇒ 取消（松手丢弃这一句，不落账、不送识别）
 *   · 横移向右 ≥ ACCEPT_DX ⇒ 接受（松手结束并走「松手识别」那条既有路径）
 *   · 中间的 `mid` 区 = 中性：**松手同样等于接受** —— 微信「松手即发送」的心智，
 *     也是最高频意图。左右滑只是「改主意」的显式路径，不许让中性松手变成「什么都不发生」。
 *   · 纵向（原来的上滑 dy > 60）**不再参与判定**：手指往上离开屏幕没有明确语义
 *     （原型注释逐字：「手指往上离开屏幕则『滑出去就没语义』」）。
 *     旧的 `CANCEL_DY = 60`（上滑取消）已随 B1 删除，不要在两个页面里各留一份尸体常量。
 *
 * 阈值取**不对称**（原型 `P:247` 的结论，同一条理由写在下面）：
 *   右滑阈值比左滑小 —— 右手单手持机时，拇指向右滑的行程会被屏幕右边缘截断，
 *   若也要求 56px，右手用户经常滑不到「接受」。原型演示统一 56px（它不实现不对称），
 *   真机按 +32 / −56 落地。
 */

/** 手势三态：`mid` 中性（松手=接受）/ `cancel` 松手取消 / `accept` 松手即接受 */
export type VoiceSwipeState = 'mid' | 'cancel' | 'accept';

/** 阈值（px，相对按下点的横向位移） */
export const VOICE_SWIPE = {
  /** 左移达此值 ⇒ 取消。中文文案「取消」在左半弧。 */
  CANCEL_DX: -56,
  /** 右移达此值 ⇒ 接受。比左滑小，见文件头「不对称」说明。 */
  ACCEPT_DX: 32,
} as const;

/**
 * 横向位移 → 手势态（纯函数，可单测；两侧页面共用）。
 * 输入一律做有限数兜底：真机 touch 事件的 `clientX` 偶发缺失（脏值 NaN），
 * 若让 NaN 一路传下去，`NaN >= 32` 恒 false ⇒ 永远 mid，用户会觉得「滑了没反应」。
 */
export function decideVoiceSwipe(dx: number): VoiceSwipeState {
  const x = Number.isFinite(dx) ? dx : 0;
  if (x <= VOICE_SWIPE.CANCEL_DX) return 'cancel';
  if (x >= VOICE_SWIPE.ACCEPT_DX) return 'accept';
  return 'mid';
}

/** 按下点 → 当前触点 的横向位移（右为正）。集中取一次，避免两页各写一套 `clientX` 兜底。 */
export function swipeDx(startX: number, currentX: number): number {
  const a = Number.isFinite(startX) ? startX : 0;
  const b = Number.isFinite(currentX) ? currentX : a;
  return b - a;
}

/** 是否「松手就丢弃」。两个页面判 onVoiceEnd 时都用它，避免 `=== 'cancel'` 被抄错成 `!== 'accept'`。 */
export function swipeCancels(state: VoiceSwipeState): boolean {
  return state === 'cancel';
}
