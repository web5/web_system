import { describe, expect, it } from 'vitest'
import { createOpenAiState, parseOpenAiChunk, streamOpenAi, type OpenAiDelta } from './openaiSse'

const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}): string =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, ...extra }] })}\n\n`

describe('OpenAI 兼容 SSE 解析', () => {
  it('答案与思考分开（推理模型先 reasoning 后 content）', () => {
    const st = createOpenAiState()
    const out = [
      ...parseOpenAiChunk(st, chunk({ reasoning_content: '想一下' })),
      ...parseOpenAiChunk(st, chunk({ content: '收到' })),
    ]
    expect(out).toEqual([
      { type: 'reasoning', text: '想一下' },
      { type: 'token', text: '收到' },
    ])
  })

  it('半包拼接：事件跨块不丢字', () => {
    const st = createOpenAiState()
    const full = chunk({ content: '跨块内容' })
    const a = parseOpenAiChunk(st, full.slice(0, 20))
    const b = parseOpenAiChunk(st, full.slice(20))
    expect(a).toEqual([])
    expect(b).toEqual([{ type: 'token', text: '跨块内容' }])
  })

  it('[DONE] 与 finish_reason 都产 done', () => {
    const st = createOpenAiState()
    expect(parseOpenAiChunk(st, 'data: [DONE]\n\n')).toEqual([{ type: 'done' }])
    const st2 = createOpenAiState()
    expect(parseOpenAiChunk(st2, chunk({}, { finish_reason: 'stop' }))).toEqual([
      { type: 'done', finishReason: 'stop' },
    ])
  })

  it('usage 帧被识别', () => {
    const st = createOpenAiState()
    const payload = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } })}\n\n`
    expect(parseOpenAiChunk(st, payload)).toEqual([{ type: 'usage', promptTokens: 7, completionTokens: 3 }])
  })

  it('错误帧抛错；keepalive 与非 JSON 跳过', () => {
    const st = createOpenAiState()
    expect(parseOpenAiChunk(st, ': keepalive\n\n')).toEqual([])
    expect(parseOpenAiChunk(st, 'data: not-json\n\n')).toEqual([])
    const err = `data: ${JSON.stringify({ error: { message: '配额不足' } })}\n\n`
    expect(parseOpenAiChunk(st, err)).toEqual([{ type: 'error', message: '配额不足' }])
  })

  it('streamOpenAi 遇到 error 帧必须抛出（不吞错）', async () => {
    async function* src(): AsyncGenerator<string> {
      yield `data: ${JSON.stringify({ error: { message: 'boom' } })}\n\n`
    }
    const got: OpenAiDelta[] = []
    await expect(async () => {
      for await (const d of streamOpenAi(src())) got.push(d)
    }).rejects.toThrow('boom')
  })

  it('streamOpenAi 遇 done 终止', async () => {
    async function* src(): AsyncGenerator<string> {
      yield chunk({ content: 'a' })
      yield 'data: [DONE]\n\n'
      yield chunk({ content: '不该出现' })
    }
    const got: OpenAiDelta[] = []
    for await (const d of streamOpenAi(src())) got.push(d)
    expect(got.map((d) => d.type)).toEqual(['token', 'done'])
  })
})

describe('工具调用增量', () => {
  it('id/name 在第一块，arguments 分块拼接', () => {
    const st = createOpenAiState()
    const a = parseOpenAiChunk(
      st,
      chunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'data_quote', arguments: '{"codes":' } }] }),
    )
    expect(a).toEqual([
      { type: 'tool_call', index: 0, id: 'call_1', name: 'data_quote', arguments: '{"codes":' },
    ])

    const b = parseOpenAiChunk(
      st,
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"600309"}' } }] }),
    )
    expect(b).toEqual([{ type: 'tool_call', index: 0, arguments: '"600309"}' }])
  })
})
