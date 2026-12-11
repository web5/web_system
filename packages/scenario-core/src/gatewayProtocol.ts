// gateway 通道协议适配（纯 TS）—— web_system `/api/ai-agent/agent/run` 的 SSE 帧 → 领域事件。
//
// 背景（2026-12-10 实测）：gateway 发的是
//   data: {"type":"intent","runId":"…","intent":{"agentId":"general","via":"fallback"}}
//   data: {"type":"content_delta","content":"收到","step":0}
//   data: {"type":"final","content":"收到","conversationId":"…","usage":{…}}
// 而 `@fangcun/collab` 的 streamSse 只认 `token` 字段 / `[DONE]`（那份契约是冻结的），
// 其余帧统一归成 info。所以**适配必须发生在 gateway 通道这一侧**：
// 不去改冻结的解析器，而是在这里把 info.data 的 `type` 映射成 token / done / usage。
//
// 这份映射单独抽出来是为了可单测：协议一旦变更，测试会先红。

export interface GatewayUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

function num(v: unknown): number | undefined {
  if (v === null || v === undefined) return undefined;
  // 空串不能 Number('') → 0：那会把「没给」显示成「用了 0」
  if (typeof v === 'string' && v.trim().length === 0) return undefined;
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** gateway 的 usage 有三种键名风格（snake / camel / input-output），统一成 prompt/completion */
export function normalizeGatewayUsage(raw: unknown): GatewayUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const u = raw as Record<string, unknown>;
  const promptTokens = num(u['prompt_tokens'] ?? u['promptTokens'] ?? u['inputTokens']);
  const completionTokens = num(u['completion_tokens'] ?? u['completionTokens'] ?? u['outputTokens']);
  const totalTokens = num(u['total_tokens'] ?? u['totalTokens']);
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) return undefined;
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

export type GatewayEvent =
  | { kind: 'intent'; agentId?: string; agentName?: string; via?: string }
  | { kind: 'delta'; content: string }
  | { kind: 'final'; content: string; conversationId?: string; usage?: GatewayUsage }
  | { kind: 'error'; message: string }
  | { kind: 'other'; type: string };

/**
 * 把一帧 gateway JSON 映射成领域事件。
 * 🔴 `final` 里的 content 是**全量**（不是增量），调用方不得把它当 delta 再追加一遍。
 */
export function mapGatewayFrame(json: Record<string, unknown>): GatewayEvent {
  const type = typeof json['type'] === 'string' ? json['type'] : 'unknown';

  if (type === 'intent') {
    const intent = (typeof json['intent'] === 'object' && json['intent'] !== null ? json['intent'] : {}) as Record<
      string,
      unknown
    >;
    return {
      kind: 'intent',
      ...(typeof intent['agentId'] === 'string' ? { agentId: intent['agentId'] } : {}),
      ...(typeof intent['agentName'] === 'string' ? { agentName: intent['agentName'] } : {}),
      ...(typeof intent['via'] === 'string' ? { via: intent['via'] } : {}),
    };
  }

  if (type === 'content_delta' || type === 'delta' || type === 'token') {
    const content = json['content'] ?? json['token'] ?? json['text'];
    return { kind: 'delta', content: typeof content === 'string' ? content : '' };
  }

  if (type === 'final') {
    const content = json['content'] ?? json['text'];
    const usage = normalizeGatewayUsage(json['usage']);
    return {
      kind: 'final',
      content: typeof content === 'string' ? content : '',
      ...(typeof json['conversationId'] === 'string' ? { conversationId: json['conversationId'] } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  if (type === 'error') {
    const message = json['error'] ?? json['message'];
    return { kind: 'error', message: typeof message === 'string' ? message : 'gateway 返回错误帧' };
  }

  return { kind: 'other', type };
}
