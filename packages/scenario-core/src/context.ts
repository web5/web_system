// 对话上下文拼装（纯 TS）—— 决定「进模型的到底是哪几段字」。
//
// 口径（spec fangcun-conversation）：
//   - system 在最前，固定角色与硬规则；
//   - 历史只带最近 maxTurns 轮（默认 8），单条超长截断；
//   - 当前用户消息永远最后，且不截断（它就是这一轮要处理的东西）。
//
// OpenAI 兼容通道用 `buildChatMessages`（结构化 messages）；
// gateway 通道只收 userInput，用 `composeGatewayInput` 压成文本前缀。

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface BuildMessagesInput {
  system?: string;
  history: ChatTurn[];
  user: string;
  /** 历史轮数（1 轮 = user+assistant 两条），默认 8 */
  maxTurns?: number;
  /** 单条历史最大字符，默认 2000 */
  maxCharsPerTurn?: number;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

const DEFAULT_TURNS = 8;
const DEFAULT_CHARS = 2000;

function truncateTurn(turn: ChatTurn, maxChars: number): ChatTurn {
  const content = String(turn.content ?? '');
  if (content.length <= maxChars) return { role: turn.role, content };
  return { role: turn.role, content: `${content.slice(0, maxChars)}…（已截断）` };
}

/** 取最近 N 轮（N*2 条），并逐条截断；保持原顺序 */
export function trimHistory(history: ChatTurn[], maxTurns = DEFAULT_TURNS, maxCharsPerTurn = DEFAULT_CHARS): ChatTurn[] {
  const list = Array.isArray(history) ? history.filter((t) => t && typeof t.content === 'string' && t.content.length > 0) : [];
  const keep = Math.max(0, Math.floor(maxTurns)) * 2;
  const sliced = keep === 0 ? [] : list.slice(Math.max(0, list.length - keep));
  return sliced.map((t) => truncateTurn(t, Math.max(100, maxCharsPerTurn)));
}

export function buildChatMessages(input: BuildMessagesInput): ChatMessage[] {
  const out: ChatMessage[] = [];
  const system = String(input.system ?? '').trim();
  if (system.length > 0) out.push({ role: 'system', content: system });
  for (const turn of trimHistory(input.history ?? [], input.maxTurns, input.maxCharsPerTurn)) {
    out.push({ role: turn.role, content: turn.content });
  }
  out.push({ role: 'user', content: String(input.user ?? '') });
  return out;
}

/** gateway 通道：把 system 与历史压成文本（该通道只接受一个 userInput 字段） */
export function composeGatewayInput(input: BuildMessagesInput): string {
  const system = String(input.system ?? '').trim();
  const history = trimHistory(input.history ?? [], input.maxTurns, input.maxCharsPerTurn);
  const parts: string[] = [];
  if (system) parts.push(`【角色与规则】\n${system}`);
  if (history.length > 0) {
    parts.push(
      `【对话历史】\n${history
        .map((t) => `${t.role === 'user' ? '用户' : '助手'}：${t.content}`)
        .join('\n')}`,
    );
  }
  parts.push(`【当前问题】\n${String(input.user ?? '')}`);
  return parts.join('\n\n');
}
