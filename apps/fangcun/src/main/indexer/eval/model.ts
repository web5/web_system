import { chatCompletionsUrl, loadConfig, type AppConfig } from '../../config';

/**
 * 评测用的模型调用（spec fangcun-index-evaluation）。
 *
 * 与对话通道共用凭证，但**独立调用**：温度 0、非流式、短输出、可计数。
 * 只支持 openai 兼容通道；gateway 通道（只收 userInput 的自家协议）不用于评测。
 */
export interface EvalAskOptions {
  cfg?: AppConfig;
  /** 单次请求超时（默认 30s） */
  timeoutMs?: number;
  /** 输出上限（默认 400 tokens，够出题/判断） */
  maxTokens?: number;
}

/** 出题用哪个模型：显式配置的 evalModel 优先，否则沿用主模型 */
export function resolveEvalModel(cfg: { model?: string; evalModel?: string }): string | undefined {
  const evalModel = typeof cfg.evalModel === 'string' ? cfg.evalModel.trim() : '';
  if (evalModel.length > 0) return evalModel;
  const model = typeof cfg.model === 'string' ? cfg.model.trim() : '';
  return model.length > 0 ? model : undefined;
}

export function createEvalAsk(opts: EvalAskOptions = {}): (prompt: string) => Promise<string> {
  const cfg = opts.cfg ?? loadConfig();
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxTokens = opts.maxTokens ?? 400;

  return async (prompt: string): Promise<string> => {
    if (cfg.provider !== 'openai') throw new Error('评测只支持 openai 兼容通道');
    if (!cfg.token) throw new Error('没有可用的模型凭证');
    // 出题是长串调用：一次网络抖动不该让整批作废（实测 50 题时碰到过 fetch failed）
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await callOnce(prompt);
      } catch (err) {
        lastErr = err;
        if (attempt < 1) await new Promise((r) => setTimeout(r, 400));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('模型调用失败');
  };

  async function callOnce(prompt: string): Promise<string> {
    const res = await fetch(chatCompletionsUrl(cfg), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify({
        model: resolveEvalModel(cfg),
        temperature: 0,
        max_tokens: maxTokens,
        stream: false,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`模型调用失败 ${res.status}：${detail.slice(0, 120)}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return String(json.choices?.[0]?.message?.content ?? '');
  }
}
