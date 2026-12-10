// 回合状态机 reducer 契约（含 U2 死锁态修复，T2）。
//
// U2：原 reducer 中 AcceptPending 与 NeedConfirm 没有任何出边，是「不可逃逸态」——
// 桌面产品绝不能卡死。本文件验证 TIMEOUT 出边已补、状态机无死锁态。
import { describe, it, expect } from 'vitest'
import { reducer, AgentState, type AgentEvent } from './agentState'

const ALL_EVENTS: AgentEvent['type'][] = [
  'AI_SUBMIT',
  'ACCEPT',
  'REJECT',
  'HUMAN_EDIT',
  'CONTINUE',
  'CONFLICT_DETECTED',
  'NEED_CONFIRM',
  'TIMEOUT',
]

describe('reducer 基本流转', () => {
  it('Idle + AI_SUBMIT → Generating', () => {
    expect(reducer(AgentState.Idle, { type: 'AI_SUBMIT' })).toBe(AgentState.Generating)
  })
  it('Generating + ACCEPT → AcceptPending，+ REJECT → Idle', () => {
    expect(reducer(AgentState.Generating, { type: 'ACCEPT' })).toBe(AgentState.AcceptPending)
    expect(reducer(AgentState.Generating, { type: 'REJECT' })).toBe(AgentState.Idle)
  })
})

describe('U2 死锁态修复', () => {
  it('AcceptPending + TIMEOUT → Idle（解除不可逃逸态）', () => {
    expect(reducer(AgentState.AcceptPending, { type: 'TIMEOUT' })).toBe(AgentState.Idle)
  })
  it('NeedConfirm + TIMEOUT → Idle（解除不可逃逸态，默认保留人工改动）', () => {
    expect(reducer(AgentState.NeedConfirm, { type: 'TIMEOUT' })).toBe(AgentState.Idle)
  })
  it('无死锁态：每个非 Idle 状态都存在使其离开的事件（静态检查）', () => {
    const nonTerminal = Object.values(AgentState).filter((s) => s !== AgentState.Idle)
    for (const s of nonTerminal) {
      const hasEscape = ALL_EVENTS.some(
        (et) => reducer(s, { type: et } as AgentEvent) !== s,
      )
      expect(hasEscape).toBe(true)
    }
  })
})
