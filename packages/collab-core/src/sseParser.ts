// SSE 桥接解析器（纯函数，桌面端新增维 B1 的落地点，对应 demo api/aiClient.ts 的解析部分）。
//
// demo 的 api/aiClient.ts 把「fetch + 解析 + 生成器」耦合在渲染进程；桌面端按 D2 把连接持有
// 移到主进程，这里只保留【纯解析】逻辑，使其可在主进程与契约测试间共享、可单测。
//
// 输入：逐块文本片段（主进程用 TextDecoder 解码 ReadableStream 后喂入）。
// 输出：领域事件序列。约定：
//   - `data: {"token":"x"}` → token
//   - `data: {"error":"..."}` → error
//   - `data: [DONE]` 或 JSON 含 done/final/summary → done / info
//   - `: keepalive` 注释帧 → 跳过（不进业务层）
//   - 非 JSON 行 → 跳过

export type AiDomainEvent =
  | { type: 'token'; text: string }
  | { type: 'error'; message: string }
  | { type: 'done' }
  | { type: 'info'; kind: string; data: unknown }

export interface SseParseState {
  /** 半包缓冲：上一次没凑齐一个完整事件（\n\n 分隔）的尾部 */
  buf: string
}

export function createSseState(): SseParseState {
  return { buf: '' }
}

/**
 * 处理一个文本片段，返回本片段内【已完整】的事件；不完整的尾部留在 state.buf 供下次拼接。
 * 调用方应按「逐块」调用：fetch 每读一块 decode 后调用一次，流结束后再调用一次以 flush 末尾。
 */
export function parseSseChunk(state: SseParseState, chunk: string): AiDomainEvent[] {
  state.buf += chunk
  const blocks = state.buf.split('\n\n')
  // 最后一段可能不完整（半包），留到下一轮
  state.buf = blocks.pop() ?? ''

  const out: AiDomainEvent[] = []
  for (const block of blocks) {
    if (!block.trim()) continue
    const lines = block.split('\n')
    let eventName = 'message'
    const dataParts: string[] = []
    for (const line of lines) {
      if (line.startsWith(':')) continue // `: keepalive` 等注释帧 → 跳过（不进业务层）
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim()
        continue
      }
      if (line.startsWith('data:')) {
        dataParts.push(line.slice(5).trim())
        continue
      }
    }
    // 纯注释帧（如 `: keepalive`）且无可解析数据 → 跳过
    if (dataParts.length === 0) continue

    const payload = dataParts.join('\n')
    if (payload === '[DONE]') {
      out.push({ type: 'done' })
      continue
    }
    let json: Record<string, unknown>
    try {
      json = JSON.parse(payload)
    } catch {
      // 跳过非 JSON / 心跳
      continue
    }
    if (typeof json['error'] === 'string') {
      out.push({ type: 'error', message: json['error'] })
      continue
    }
    if (typeof json['token'] === 'string') {
      out.push({ type: 'token', text: json['token'] })
      continue
    }
    // intent / tool / observation / usage / final / summary 等 → 归并 info，降低协议泄漏面（B1）
    out.push({ type: 'info', kind: eventName, data: json })
  }
  return out
}
