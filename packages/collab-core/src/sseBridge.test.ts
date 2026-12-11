// SSE 桥接解析器契约（由 web demo api/aiClient.test.ts 改造迁移，D2 / B1）。
//
// 语义契约不变（三终态、错误帧必抛、非 JSON 跳过、[DONE] 终止）：demo 的 streamAi 把
// fetch+解析+生成器耦合在渲染进程，桌面端按 D2 把连接持有移到主进程；此处测试对象改为
// 纯解析器 streamSse（实现位置迁移，语义契约冻结）。错误帧必须【抛出】给调用方——
// 绝不允许静默吞掉后把已累积的半截文本当成完整结果落地（先红后绿锚点）。
import { describe, it, expect } from 'vitest'
import { streamSse } from './sseStream'

async function* framesToStream(frames: string[]): AsyncGenerator<string> {
  for (const f of frames) yield f
}

async function drainTokens(frames: string[]): Promise<string[]> {
  const out: string[] = []
  for await (const e of streamSse(framesToStream(frames))) {
    if (e.type === 'token') out.push(e.text)
  }
  return out
}

describe('SSE 桥接解析器契约', () => {
  it('正常 token 帧按序产出', async () => {
    expect(
      await drainTokens([
        'data: {"token":"你"}\n\n',
        'data: {"token":"好"}\n\n',
        'data: [DONE]\n\n',
      ]),
    ).toEqual(['你', '好'])
  })

  it('非 JSON 心跳帧被跳过，不中断流', async () => {
    expect(
      await drainTokens([
        ': ping\n\n',
        'data: {"token":"A"}\n\n',
        'data: [DONE]\n\n',
      ]),
    ).toEqual(['A'])
  })

  it('错误帧必须抛错，不许静默吞掉（先红后绿锚点）', async () => {
    await expect(
      drainTokens([
        'data: {"token":"半"}\n\n',
        'data: {"error":"upstream 500"}\n\n',
        'data: [DONE]\n\n',
      ]),
    ).rejects.toThrow('upstream 500')
  })

  it('[DONE] 帧终止流', async () => {
    expect(
      await drainTokens([
        'data: {"token":"X"}\n\n',
        'data: [DONE]\n\n',
        'data: {"token":"Y"}\n\n',
      ]),
    ).toEqual(['X'])
  })
})
