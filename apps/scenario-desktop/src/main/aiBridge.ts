import { BrowserWindow } from 'electron';
import { streamSse } from '@collab/core';
import { streamOpenAi } from '@scenario/core';
import type { AiEvent, AiRunRequest } from '../shared/types';
import { agentRunUrl, chatCompletionsUrl, configPath, loadConfig, type AppConfig } from './config';
import type { FileReadOutput } from './tools/fileRead';
import { runTool } from './tools';

/** 当前回合的取消句柄（B3）：同一时刻只允许一个模型回合 */
let currentAbort: AbortController | null = null;

interface LocalIntent {
  tool: string;
  input: unknown;
  label: string;
}

const PREVIEW_CHARS = 600;

/**
 * S1 的本地工具意图识别：确定性规则，覆盖「一句话 → 一次工具 → 一条回复」这条最小链路。
 * 🔴 这不是最终形态：M1 换成模型 tool_call（模型自己决定调哪个工具），规则只作为离线兜底。
 */
export function detectLocalIntent(instruction: string): LocalIntent | null {
  const m = /^(?:\/read|@read|读文件|读取|打开|看一下)\s*[:：]?\s*(.+)$/.exec(instruction.trim());
  if (!m) return null;
  const target = m[1].trim().replace(/^["'“「『\s]+|["'”」』\s]+$/g, '');
  if (!target) return null;
  return { tool: 'file.read', input: { path: target }, label: '本地规则命中：读文件' };
}

export async function runAgent(win: BrowserWindow, req: AiRunRequest): Promise<void> {
  currentAbort?.abort();
  const abort = new AbortController();
  currentAbort = abort;

  const send = (e: AiEvent): void => {
    if (win.isDestroyed()) return;
    win.webContents.send('ai:event', e);
  };

  try {
    const local = detectLocalIntent(req.instruction);
    if (local) {
      await runLocalTurn(send, local, abort);
      return;
    }
    await runModelTurn(send, req, abort);
  } catch (err) {
    if ((err as Error).name === 'AbortError') return; // 主动取消不报错
    send({ type: 'error', message: (err as Error).message });
  } finally {
    if (currentAbort === abort) currentAbort = null;
  }
}

/** 本地回合：工具调用事件 → 结果事件 → 模板化回复（流式吐出，M1 换成模型二次生成） */
async function runLocalTurn(
  send: (e: AiEvent) => void,
  local: LocalIntent,
  abort: AbortController,
): Promise<void> {
  const callId = `call_${Date.now().toString(36)}`;
  const cfg = loadConfig();

  send({ type: 'intent', via: 'local-rule', confidence: 1 });
  send({ type: 'tool_call', callId, name: local.tool, input: local.input });

  const res = await runTool(local.tool, local.input, { allowedRoots: cfg.allowedRoots, actor: 'ai-agent' });
  if (abort.signal.aborted) return;

  if (res.needsApproval && res.approvalId) {
    send({
      type: 'approval_required',
      callId,
      name: local.tool,
      input: local.input,
      risk: 'high',
      approvalId: res.approvalId,
    });
    send({ type: 'done' });
    return;
  }

  const preview = toPreview(res.data);
  send({
    type: 'tool_result',
    callId,
    name: local.tool,
    ok: res.ok,
    data: preview,
    ...(res.error !== undefined ? { error: res.error } : {}),
    as_of: res.as_of ?? new Date().toISOString(),
  });

  for (const chunk of composeReply(res)) {
    if (abort.signal.aborted) return;
    send({ type: 'token', text: chunk });
  }
  send({ type: 'info', kind: 'local-loop', data: { note: 'S1 本地规则回合：模型二次生成在 M1 接入' } });
  send({ type: 'done' });
}

function toPreview(data: unknown): unknown {
  if (typeof data !== 'object' || data === null) return data;
  const file = data as FileReadOutput;
  if (typeof file.text !== 'string') return data;
  return {
    path: file.path,
    totalBytes: file.totalBytes,
    readBytes: file.readBytes,
    truncated: file.truncated,
    lineCount: file.lineCount,
    preview: file.text.slice(0, PREVIEW_CHARS),
  };
}

function composeReply(res: { ok: boolean; error?: string; data?: unknown; as_of?: string }): string[] {
  if (!res.ok) {
    return chunkify(
      `读取失败：${res.error ?? '未知原因'}\n` +
        '提示：直接发「/read」（不带路径）会弹出系统文件选择，不用手打路径。\n' +
        `（as_of ${res.as_of ?? '-'}）`,
    );
  }
  const file = res.data as FileReadOutput | undefined;
  if (!file || typeof file.text !== 'string') return chunkify('工具返回了空内容。');

  const sizeText = file.truncated
    ? `${file.readBytes} / ${file.totalBytes} 字节（已截断）`
    : `${file.totalBytes} 字节`;
  const head = file.text
    .split('\n')
    .slice(0, 6)
    .join('\n')
    .trim();

  const reply = [
    `已读取 ${file.path}`,
    `规模：${file.lineCount} 行 · ${sizeText}`,
    `as_of：${res.as_of ?? '-'}`,
    '',
    '开头几行：',
    head.length > 0 ? head : '（空文件）',
    '',
    `下一步可用产物区把这批内容整理成【研究判断】或【公众号草稿】——S1 只打通读取与回显，写作模板在 S2。`,
  ].join('\n');

  return chunkify(reply);
}

function chunkify(text: string, size = 48): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

/** 把 fetch 的 ReadableStream 解码成逐块文本（{ stream: true } 处理多字节字符跨块截断） */
function sseChunks(res: Response): AsyncGenerator<string> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  return (async function* gen(): AsyncGenerator<string> {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      yield decoder.decode(value, { stream: true });
    }
  })();
}

/**
 * 模型回合：主进程持 SSE + 解析，渲染进程只订阅事件（原型 D2 的延伸）。
 * 通道由 config.provider 决定，渲染层无感。
 */
async function runModelTurn(
  send: (e: AiEvent) => void,
  req: AiRunRequest,
  abort: AbortController,
): Promise<void> {
  const cfg = loadConfig();
  if (!cfg.token) {
    send({
      type: 'error',
      message: `模型通道未配置 token（${configPath()} 里的 token，或环境变量 AI_AGENT_TOKEN）。S1 可先用「/read <路径>」走本地工具回合。`,
    });
    send({ type: 'done' });
    return;
  }
  if (cfg.provider === 'openai') await runOpenAiTurn(send, req, abort, cfg);
  else await runGatewayTurn(send, req, abort, cfg);
}

/** OpenAI 兼容通道（TokenHub / DeepSeek / 通义 / GLM…）：chunk 格式是 choices[0].delta */
async function runOpenAiTurn(
  send: (e: AiEvent) => void,
  req: AiRunRequest,
  abort: AbortController,
  cfg: AppConfig,
): Promise<void> {
  if (!cfg.model) {
    send({ type: 'error', message: 'openai 通道未配置模型名（环境变量 AI_MODEL 或 config.json 的 model）' });
    send({ type: 'done' });
    return;
  }

  send({ type: 'intent', via: `model:${cfg.provider}/${cfg.model}` });
  const res = await fetch(chatCompletionsUrl(cfg), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.token}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      stream: true,
      messages: [{ role: 'user', content: req.instruction }],
    }),
    signal: abort.signal,
  });

  if (!res.ok || !res.body) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    send({ type: 'error', message: `模型端点返回 HTTP ${res.status}${detail ? `：${detail}` : ''}` });
    send({ type: 'done' });
    return;
  }

  for await (const d of streamOpenAi(sseChunks(res))) {
    if (abort.signal.aborted) return;
    if (d.type === 'token') send({ type: 'token', text: d.text });
    else if (d.type === 'reasoning') send({ type: 'reasoning', text: d.text });
    else if (d.type === 'usage') {
      send({ type: 'usage', promptTokens: d.promptTokens, completionTokens: d.completionTokens });
    } else if (d.type === 'done') {
      send({ type: 'done' });
      return;
    }
  }
  send({ type: 'done' });
}

/** gateway 通道（web_system /api/ai-agent/agent/run，自家事件协议） */
async function runGatewayTurn(
  send: (e: AiEvent) => void,
  req: AiRunRequest,
  abort: AbortController,
  cfg: AppConfig,
): Promise<void> {
  send({ type: 'intent', via: 'model:gateway' });
  const res = await fetch(agentRunUrl(cfg), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.token}`,
    },
    body: JSON.stringify({
      userInput: req.instruction,
      conversationId: req.conversationId,
      model: req.model ?? cfg.model,
    }),
    signal: abort.signal,
  });

  if (!res.ok || !res.body) {
    send({ type: 'error', message: `AI 源返回 HTTP ${res.status}` });
    send({ type: 'done' });
    return;
  }

  for await (const e of streamSse(sseChunks(res))) {
    if (abort.signal.aborted) return;
    if (e.type === 'token') send({ type: 'token', text: e.text });
    else if (e.type === 'info') send({ type: 'info', kind: e.kind, data: e.data });
    else if (e.type === 'done') {
      send({ type: 'done' });
      return;
    }
  }
  send({ type: 'done' });
}

/** 取消当前回合（B3） */
export function abortAgent(): void {
  currentAbort?.abort();
  currentAbort = null;
}
