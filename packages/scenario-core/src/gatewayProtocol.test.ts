import { describe, expect, it } from 'vitest'
import { mapGatewayFrame, normalizeGatewayUsage } from './gatewayProtocol'

/** 三帧都是 2026-12-10 15:58 从本机 gateway（8180）真实抓下来的 */
const INTENT = { type: 'intent', runId: '20af8d98', intent: { agentId: 'general', agentName: '通用助手', confidence: 1, via: 'fallback', switched: false } }
const DELTA = { type: 'content_delta', content: '收到', step: 0 }
const FINAL = {
  type: 'final',
  content: '收到',
  step: 0,
  conversationId: 'd8ff968e',
  runId: '20af8d98',
  usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
}

describe('gateway SSE 帧映射', () => {
  it('content_delta → delta（这是「通道真的出字」的关键）', () => {
    expect(mapGatewayFrame(DELTA)).toEqual({ kind: 'delta', content: '收到' })
  })

  it('intent → intent（带 agentId / via）', () => {
    const e = mapGatewayFrame(INTENT)
    expect(e.kind).toBe('intent')
    if (e.kind === 'intent') {
      expect(e.agentId).toBe('general')
      expect(e.via).toBe('fallback')
    }
  })

  it('final → final（content 是全量，usage 归一成 prompt/completion）', () => {
    const e = mapGatewayFrame(FINAL)
    expect(e.kind).toBe('final')
    if (e.kind === 'final') {
      expect(e.content).toBe('收到')
      expect(e.conversationId).toBe('d8ff968e')
      expect(e.usage).toEqual({ promptTokens: 12, completionTokens: 2, totalTokens: 14 })
    }
  })

  it('error 帧带 message', () => {
    expect(mapGatewayFrame({ type: 'error', error: '模型超时' })).toEqual({ kind: 'error', message: '模型超时' })
    expect(mapGatewayFrame({ type: 'error' })).toEqual({ kind: 'error', message: 'gateway 返回错误帧' })
  })

  it('未知类型不丢，归 other（调用方可以决定要不要透出）', () => {
    expect(mapGatewayFrame({ type: 'observation', x: 1 })).toEqual({ kind: 'other', type: 'observation' })
    expect(mapGatewayFrame({})).toEqual({ kind: 'other', type: 'unknown' })
  })

  it('delta 的三种写法都认（content / token / text）', () => {
    expect(mapGatewayFrame({ type: 'delta', content: 'a' })).toEqual({ kind: 'delta', content: 'a' })
    expect(mapGatewayFrame({ type: 'token', token: 'b' })).toEqual({ kind: 'delta', content: 'b' })
    expect(mapGatewayFrame({ type: 'content_delta', text: 'c' })).toEqual({ kind: 'delta', content: 'c' })
    expect(mapGatewayFrame({ type: 'content_delta' })).toEqual({ kind: 'delta', content: '' })
  })
})

describe('usage 归一化', () => {
  it('snake / camel / input-output 三种键名', () => {
    expect(normalizeGatewayUsage({ prompt_tokens: 1, completion_tokens: 2 })).toEqual({ promptTokens: 1, completionTokens: 2 })
    expect(normalizeGatewayUsage({ promptTokens: 3, completionTokens: 4 })).toEqual({ promptTokens: 3, completionTokens: 4 })
    expect(normalizeGatewayUsage({ inputTokens: 5, outputTokens: 6 })).toEqual({ promptTokens: 5, completionTokens: 6 })
  })

  it('空值/非法值不产出 0（避免把「没给」显示成「用了 0」）', () => {
    expect(normalizeGatewayUsage({})).toBeUndefined()
    expect(normalizeGatewayUsage(null)).toBeUndefined()
    expect(normalizeGatewayUsage({ prompt_tokens: 'abc' })).toBeUndefined()
    expect(normalizeGatewayUsage({ prompt_tokens: '' })).toBeUndefined()
  })
})
