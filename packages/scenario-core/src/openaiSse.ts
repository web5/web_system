// OpenAI 兼容 SSE 解析（TokenHub / DeepSeek / 通义 / GLM 等一线国产模型都走这套 chunk 格式）。
//
// 为什么要单独一份解析器：`@fangcun/collab` 的 sseParser 认的是 web_system 自家事件协议
// （`data: {"token":"x"}`）。直接调模型供应商时拿到的是 `choices[0].delta.*`，两套格式不能混。
//
// 三个必须处理的点（都在契约测试里钉死）：
//   1. 事件以空行分隔，半包留在 state.buf —— 不做就会偶发丢字；
//   2. 推理模型会先吐 `delta.reasoning_content`（思考）再吐 `delta.content`（答案），两者必须分开；
//   3. `data: [DONE]` 是结束哨兵，不是 JSON，别丢进 JSON.parse。

export type OpenAiDelta =
  | { type: 'token'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'done'; finishReason?: string }
  | { type: 'usage'; promptTokens?: number; completionTokens?: number }
  | { type: 'tool_call'; index: number; id?: string; name?: string; arguments?: string }
  | { type: 'error'; message: string };

export interface OpenAiParseState {
  /** 半包缓冲：上次没凑齐一个完整事件（\n\n 分隔）的尾部 */
  buf: string;
}

export function createOpenAiState(): OpenAiParseState {
  return { buf: '' };
}

interface ChatChunk {
  choices?: Array<{
    delta?: {
      content?: unknown;
      reasoning_content?: unknown;
      tool_calls?: Array<{
        index?: unknown;
        id?: unknown;
        function?: { name?: unknown; arguments?: unknown };
      }>;
    };
    finish_reason?: unknown;
  }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
  error?: { message?: unknown };
}

export function parseOpenAiChunk(state: OpenAiParseState, chunk: string): OpenAiDelta[] {
  state.buf += chunk;
  const blocks = state.buf.split('\n\n');
  state.buf = blocks.pop() ?? '';

  const out: OpenAiDelta[] = [];
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) continue; // `: keepalive` 等注释帧

    const payload = dataLines.join('\n');
    if (payload === '[DONE]') {
      out.push({ type: 'done' });
      continue;
    }

    let json: ChatChunk;
    try {
      json = JSON.parse(payload) as ChatChunk;
    } catch {
      continue; // 非 JSON（心跳/非标准帧）直接跳过
    }

    if (json.error && typeof json.error.message === 'string') {
      out.push({ type: 'error', message: json.error.message });
      continue;
    }

    if (json.usage) {
      const usage: OpenAiDelta = { type: 'usage' };
      if (typeof json.usage.prompt_tokens === 'number') usage.promptTokens = json.usage.prompt_tokens;
      if (typeof json.usage.completion_tokens === 'number') usage.completionTokens = json.usage.completion_tokens;
      out.push(usage);
    }

    const choice = json.choices?.[0];
    if (!choice) continue;

    const reasoning = choice.delta?.reasoning_content;
    if (typeof reasoning === 'string' && reasoning.length > 0) {
      out.push({ type: 'reasoning', text: reasoning });
    }
    const content = choice.delta?.content;
    if (typeof content === 'string' && content.length > 0) {
      out.push({ type: 'token', text: content });
    }
    // 工具调用是增量拼接的：id/name 只在第一块，arguments 分多块到达（按 index 归并）
    for (const call of choice.delta?.tool_calls ?? []) {
      const delta: OpenAiDelta = {
        type: 'tool_call',
        index: typeof call.index === 'number' ? call.index : 0,
      };
      if (typeof call.id === 'string' && call.id.length > 0) delta.id = call.id;
      if (typeof call.function?.name === 'string' && call.function.name.length > 0) delta.name = call.function.name;
      if (typeof call.function?.arguments === 'string') delta.arguments = call.function.arguments;
      out.push(delta);
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
      out.push({ type: 'done', finishReason: choice.finish_reason });
    }
  }
  return out;
}

/** 把「逐块文本源」转成 delta 流；收到 done 即终止（与 @fangcun/collab 的 streamSse 同形） */
export async function* streamOpenAi(chunks: AsyncIterable<string>): AsyncGenerator<OpenAiDelta> {
  const state = createOpenAiState();
  for await (const chunk of chunks) {
    for (const d of parseOpenAiChunk(state, chunk)) {
      if (d.type === 'error') throw new Error(d.message);
      yield d;
      if (d.type === 'done') return;
    }
  }
}
