import { createSseState, parseSseChunk, type AiDomainEvent } from './sseParser'

/**
 * 把任意「逐块文本源」（如主进程 fetch ReadableStream 的解码片段）转成领域事件流。
 *
 * 契约（B1 / 错误帧必抛锚点）：
 *   - 错误帧（error）必须【抛出】给调用方，绝不静默吞掉——
 *     否则调用方会把已累积的半截文本当成完整结果落地（demo aiClient 修过的 bug）。
 *   - `done` / `[DONE]` 终止流。
 *
 * 主进程 aiBridge 用真实 fetch ReadableStream 喂入；契约测试用内存帧喂入（确定性）。
 */
export async function* streamSse(chunks: AsyncIterable<string>): AsyncGenerator<AiDomainEvent> {
  const state = createSseState()
  for await (const chunk of chunks) {
    for (const e of parseSseChunk(state, chunk)) {
      if (e.type === 'error') throw new Error(e.message)
      yield e
      if (e.type === 'done') return
    }
  }
}
