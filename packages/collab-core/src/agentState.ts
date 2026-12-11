// 回合状态机（⑤）：状态枚举 + 纯函数 reducer。
//
// 注意：本文件只保留【纯函数】部分（枚举 / 事件类型 / reducer），不依赖任何框架，
// 以便桌面端与 web demo 共享（D1）。Vue 侧的 useAgentState 钩子在渲染进程自行包裹。
//
// U2（T2 死锁态修复）：原 reducer 中 AcceptPending 与 NeedConfirm 没有任何出边，
// 是「不可逃逸态」——桌面产品绝不能卡死。此处为两者补 TIMEOUT 出边：
//   - AcceptPending + TIMEOUT → Idle（等待用户接受期间超时，放弃本次 AI 落地）
//   - NeedConfirm + TIMEOUT → Idle（交叉确认等待超时，默认保留人工改动）
// 配套死锁静态检查见 agentState.test.ts。

export enum AgentState {
  Idle = 'IDLE',
  Generating = 'GENERATING',
  AcceptPending = 'ACCEPT_PENDING',
  HumanEditing = 'HUMAN_EDITING',
  Reconcile = 'RECONCILE',
  Conflict = 'CONFLICT',
  NeedConfirm = 'NEED_CONFIRM',
}

export type AgentEvent =
  | { type: 'AI_SUBMIT' }
  | { type: 'ACCEPT' }
  | { type: 'REJECT' }
  | { type: 'HUMAN_EDIT' }
  | { type: 'CONTINUE' }
  | { type: 'CONFLICT_DETECTED' }
  | { type: 'NEED_CONFIRM' }
  // U2：死锁态出边（见文件头注释）
  | { type: 'TIMEOUT' }

export function reducer(s: AgentState, e: AgentEvent): AgentState {
  switch (s) {
    case AgentState.Idle:
      return e.type === 'AI_SUBMIT' ? AgentState.Generating : s
    case AgentState.Generating:
      if (e.type === 'ACCEPT') return AgentState.AcceptPending
      if (e.type === 'REJECT') return AgentState.Idle
      if (e.type === 'HUMAN_EDIT') return AgentState.HumanEditing
      return s
    case AgentState.AcceptPending:
      // U2：死锁态出边（等待用户接受期间超时 → 放弃本次 AI 落地）
      if (e.type === 'TIMEOUT') return AgentState.Idle
      return s
    case AgentState.HumanEditing:
      return e.type === 'CONTINUE' ? AgentState.Reconcile : s
    case AgentState.Reconcile:
      return e.type === 'CONFLICT_DETECTED' ? AgentState.Conflict : s
    case AgentState.Conflict:
      if (e.type === 'NEED_CONFIRM') return AgentState.NeedConfirm
      if (e.type === 'ACCEPT') return AgentState.AcceptPending
      return s
    case AgentState.NeedConfirm:
      // U2：死锁态出边（交叉确认等待超时 → 默认保留人工改动）
      if (e.type === 'TIMEOUT') return AgentState.Idle
      return s
    default:
      return s
  }
}
