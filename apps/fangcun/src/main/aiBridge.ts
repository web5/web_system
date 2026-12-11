import { BrowserWindow } from 'electron';
import { streamSse } from '@fangcun/collab';
import {
  buildChatMessages,
  composeGatewayInput,
  composeUserPrompt,
  getBuiltinPack,
  mapGatewayFrame,
  streamOpenAi,
  type ChatMessage,
} from '@fangcun/core';
import { postSse } from './gatewayTransport';
import type { AiEvent, AiRunRequest } from '../shared/types';
import { agentRunUrl, chatCompletionsUrl, configPath, loadConfig, type AppConfig } from './config';
import type { FileReadOutput } from './tools/fileRead';
import { resolveReadTarget } from './tools/resolveTarget';
import { runTool, waitForApproval } from './tools';
import { buildModelTools, compactToolResult, modelToolPromptNote } from './tools/openAiTools';
import { appendMessage, createConversation, getConversation, linkConversation, type StoredCard } from './conversations';
import { activeMemoriesForInjection } from './memory';
import { openIndexDb } from './indexer/db';
import { buildSpatialMap } from './indexer/map';
import { buildPrefetch } from './indexer/prefetch';
import { citationNote, verifyCitations } from './indexer/citations';
import { recordIndexEvent, type IndexEventType } from './indexer/events';
import { estimateTokens, quotaExceeded, formatTokenCount, totalTokens } from './usage';
import { readUsage, recordUsage } from './usageStore';

/** 当前回合的取消句柄（B3）：同一时刻只允许一个模型回合 */
let currentAbort: AbortController | null = null;

interface LocalIntent {
  tool: string;
  /** `/read` 之后的原始内容（可能是「路径 + 一句话」） */
  remainder: string;
  label: string;
}

const PREVIEW_CHARS = 600;
/** 带给模型的正文上限：产品口径是「原文不出本机，只发必要片段」，这里给一个硬上限并明示 */
const CHAIN_CHAR_LIMIT = 12000;
/**
 * 模型请求的硬上限：连接挂死时不能把整回合拖住（实测 2026-12-10：网络抖动导致冒烟挂 10 分钟）。
 * 120s 对长回答也够用；超时按「错误」上报，而不是静默停住。
 */
const MODEL_TIMEOUT_MS = 120_000;

/** 场景包没写 systemPrompt 时的兜底（与内置 stock-research 同口径的精简版） */
/** 一次回合最多执行多少轮工具（之后只允许作答，防止无限循环烧 token） */
const MAX_TOOL_ROUNDS = 10;

/** 改稿意图：有打开文稿时，强制模型第一轮调用 artifact_propose（否则它常只解释不动手） */
const EDIT_INTENT = /改|修改|调整|删除|删掉|去掉|替换|润色|精简|扩写|改写|格式|空行|间距|间隙|排版|缩短|压缩|加长|续写/;

/** 埋点（失败静默）：观测不该打断对话 */
function recordEventSafe(type: IndexEventType, payload: Record<string, unknown>): void {
  try {
    const db = openIndexDb();
    try {
      recordIndexEvent(db, { type, payload });
    } finally {
      db.close();
    }
  } catch {
    // 忽略
  }
}

/** L0 空间地图（≤400 字）：每轮注入，让模型知道「用户空间里有什么」 */
function spatialMapNote(): string {
  try {
    const db = openIndexDb();
    try {
      return buildSpatialMap(db).text;
    } finally {
      db.close();
    }
  } catch {
    // 索引库坏了不能挡住对话：地图缺失时按「没有空间」处理
    return '';
  }
}

const DEFAULT_SYSTEM = [
  '你是「方寸」的投研写作助手。',
  '硬规则：数字必须来自工具结果并带来源与 as_of；没有数据就说没有；不预测价格、不构成投资建议；',
  '需要澄清最多问 1 个问题；改产物前先说明改哪一段。',
].join('\n');

interface ModelPayload {
  messages: ChatMessage[];
  /** gateway 通道只收 userInput，用压平后的文本 */
  gatewayInput: string;
  /** 当前打开的文稿（提议改稿的目标） */
  docPath?: string;
  /** 用户这句话是「改稿」意图：强制模型第一轮就调 artifact_propose */
  forceArtifact?: boolean;
  /** 用户当前选中的文字 */
  selection?: string;
}

function modelSignal(caller: AbortSignal): AbortSignal {
  return AbortSignal.any([caller, AbortSignal.timeout(MODEL_TIMEOUT_MS)]);
}

/**
 * S1 的本地工具意图识别：确定性规则，覆盖「一句话 → 一次工具 → 一条回复」。
 * 🔴 最终形态是模型自己决定调哪个工具（M1），规则只作离线兜底。
 */
export function detectLocalIntent(instruction: string): LocalIntent | null {
  const m = /^(?:\/read|@read|读文件|读取|打开|看一下)\s*[:：]?\s*([\s\S]+)$/.exec(instruction.trim());
  if (!m) return null;
  const remainder = m[1].trim().replace(/^["'“「『\s]+|["'”」』\s]+$/g, '');
  if (!remainder) return null;
  return { tool: 'file.read', remainder, label: '本地规则命中：读文件' };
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
    const cfg = loadConfig();
    const pack = getBuiltinPack(cfg.packId);
    const systemBase = (pack?.systemPrompt ?? '').trim() || DEFAULT_SYSTEM;
    const toolNote = [
      spatialMapNote(),
      '【空间优先】凡涉及「我的/上次/那份/我写的」先 kb_search；索引只能证明「你说过/写过」，行情口径仍走 data.*；引用带 path#Lx-Ly。',
      modelToolPromptNote(),
      req.docPath
        ? '当前文稿全文已在「产物区」上下文里，改稿/改格式直接用 artifact_propose，不要重复 file.read 当前文稿。'
        : '',
      req.selection
        ? `用户当前选中了这段文字（「选中」就指它，未另说明时优先改这段）：\n${req.selection.slice(0, 20000)}`
        : '',
      (() => {
        const memories = activeMemoriesForInjection(20);
        if (memories.length === 0) return '';
        return [
          '【长期记忆（用户已确认，可作背景；冲突时以当前对话为准）】',
          ...memories.map((m) => `- [${m.kind}] ${m.text}`),
        ].join('\n');
      })(),
    ]
      .filter(Boolean)
      .join('\n');
    const system = cfg.provider === 'openai' ? `${systemBase}\n\n${toolNote}` : systemBase;

    // 会话：没有 id 就新建；有 id 读历史（读不到也新建，不阻断）
    const conversation = req.conversationId
      ? (await getConversation(req.conversationId)) ??
        (await createConversation(req.bundleId ? { bundleId: req.bundleId } : {}))
      : await createConversation(req.bundleId ? { bundleId: req.bundleId } : {});
    if (req.bundleId && conversation.bundleId !== req.bundleId) {
      await linkConversation(conversation.id, req.bundleId);
      conversation.bundleId = req.bundleId;
    }
    const last = conversation.messages[conversation.messages.length - 1];
    const duplicate =
      last?.role === 'user' &&
      last.content === req.instruction &&
      Date.now() - Date.parse(last.createdAt) < 60_000;
    const history = (duplicate ? conversation.messages.slice(0, -1) : conversation.messages).map((m) => ({
      role: m.role,
      content: m.content,
    }));
    if (!duplicate) await appendMessage(conversation.id, { role: 'user', content: req.instruction });
    send({ type: 'info', kind: 'conversation', data: { conversationId: conversation.id } });

    // 🔴 产物区内容必须进模型：此前只发 instruction，用户「把这篇格式化一下」会被答「没提供内容」。
    const composed = composeUserPrompt({ instruction: req.instruction, docSnapshot: req.docSnapshot });
    if (composed.docChars > 0) {
      send({
        type: 'info',
        kind: 'model-context',
        data: {
          note: `已把产物区 ${composed.docChars} 字带进模型${composed.truncated ? '（超长已截断）' : ''}`,
        },
      });
    }
    // 空间指代预取（FR-7/8）：命中指代词才搜一次，结果标「未使用可忽略」放在最后一条 user 之前
    const prefetch = (() => {
      try {
        const db = openIndexDb();
        try {
          return buildPrefetch(req.instruction, db);
        } finally {
          db.close();
        }
      } catch {
        return null;
      }
    })();
    if (prefetch) {
      send({ type: 'info', kind: 'prefetch', data: { note: `已预取 ${prefetch.hits.length} 条可能相关的资料（未使用可忽略）` } });
      recordEventSafe('prefetch', { hits: prefetch.hits.length, query: req.instruction.slice(0, 60) });
    }
    const chatMessages = buildChatMessages({ system, history, user: composed.prompt });
    if (prefetch) {
      // 插在最后一条 user 之前：近因位置，别塞进 system 尾部（那里最容易被长上下文淹没）
      chatMessages.splice(Math.max(0, chatMessages.length - 1), 0, { role: 'system', content: prefetch.note });
    }
    const payload: ModelPayload = {
      messages: chatMessages,
      gatewayInput: prefetch
        ? `${composeGatewayInput({ system, history, user: composed.prompt })}\n\n${prefetch.note}`
        : composeGatewayInput({ system, history, user: composed.prompt }),
      ...(req.docPath ? { docPath: req.docPath } : {}),
      ...(req.selection ? { selection: req.selection } : {}),
      forceArtifact: Boolean(req.docPath) && EDIT_INTENT.test(req.instruction),
    };
    const turnCards: StoredCard[] = [];
    const turnStarted = Date.now();
    let answer = '';
    try {
      answer = await runModelPrompt(send, payload, abort, turnCards);
      recordEventSafe('turn', { ok: true, ms: Date.now() - turnStarted });
    } catch (err) {
      recordEventSafe('turn', { ok: false, ms: Date.now() - turnStarted });
      throw err;
    }
    if (answer.trim().length > 0 || turnCards.length > 0) {
      await appendMessage(conversation.id, {
        role: 'assistant',
        content: answer,
        ...(turnCards.length > 0 ? { cards: turnCards } : {}),
      });
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') return; // 主动取消不报错
    send({ type: 'error', message: (err as Error).message });
  } finally {
    if (currentAbort === abort) currentAbort = null;
  }
}

/**
 * 本地回合：解析路径 → 调工具 →（有尾随问题时）把文件内容带进模型二次生成。
 * `/read <路径> 分析下这个文件` 就是这条路。
 */
async function runLocalTurn(
  send: (e: AiEvent) => void,
  local: LocalIntent,
  abort: AbortController,
): Promise<void> {
  const callId = `call_${Date.now().toString(36)}`;
  const cfg = loadConfig();

  send({ type: 'intent', via: 'local-rule', confidence: 1 });

  const resolved = await resolveReadTarget(local.remainder);
  if (resolved === null) {
    send({ type: 'tool_call', callId, name: local.tool, input: { path: local.remainder } });
    send({
      type: 'tool_result',
      callId,
      name: local.tool,
      ok: false,
      error: `没找到这个文件（已按「整段 → 由长到短的前缀」逐个试过）`,
      as_of: new Date().toISOString(),
    });
    for (const chunk of chunkify(
      `没找到文件：${local.remainder}\n` +
        '提示：直接发「/read」（不带路径）会弹出系统文件选择；\n' +
        '若路径带空格，可以在路径前后加引号，例如：/read "/Users/x/成本 核算.md" 帮我总结。\n' +
        `（as_of ${new Date().toISOString()}）`,
    )) {
      if (abort.signal.aborted) return;
      send({ type: 'token', text: chunk });
    }
    send({ type: 'done' });
    return;
  }

  const input = { path: resolved.path, ...(resolved.tail ? { question: resolved.tail } : {}) };
  send({ type: 'tool_call', callId, name: local.tool, input });

  const res = await runTool(local.tool, { path: resolved.path }, {
    allowedRoots: cfg.allowedRoots,
    actor: 'ai-agent',
  });
  if (abort.signal.aborted) return;

  if (res.needsApproval && res.approvalId) {
    send({
      type: 'approval_required',
      callId,
      name: local.tool,
      input,
      risk: 'high',
      approvalId: res.approvalId,
    });
    send({ type: 'done' });
    return;
  }

  send({
    type: 'tool_result',
    callId,
    name: local.tool,
    ok: res.ok,
    data: toPreview(res.data),
    ...(res.error !== undefined ? { error: res.error } : {}),
    as_of: res.as_of ?? new Date().toISOString(),
  });

  const file = res.ok ? (res.data as FileReadOutput | undefined) : undefined;

  // 有尾随问题 + 模型通道可用 → 带文件内容进模型（这是「读文件然后分析」的正路）
  if (file && resolved.tail.length > 0 && cfg.token) {
    const { prompt, sentChars } = buildFilePrompt(file, res.as_of ?? '', resolved.tail);
    send({
      type: 'info',
      kind: 'model-chain',
      data: {
        note: `已把文件前 ${sentChars} 字 + 你的问题发给模型（${cfg.provider}${cfg.model ? `/${cfg.model}` : ''}）`,
      },
    });
    const pack = getBuiltinPack(cfg.packId);
    const system = (pack?.systemPrompt ?? '').trim() || DEFAULT_SYSTEM;
    await runModelPrompt(
      send,
      {
        messages: buildChatMessages({ system, history: [], user: prompt }),
        gatewayInput: composeGatewayInput({ system, history: [], user: prompt }),
      },
      abort,
      [],
    );
    return;
  }

  for (const chunk of composeReply(res, resolved.tail, Boolean(cfg.token))) {
    if (abort.signal.aborted) return;
    send({ type: 'token', text: chunk });
  }
  send({ type: 'info', kind: 'local-loop', data: { note: 'S1 本地规则回合：模型二次生成在 M1 全面接' } });
  send({ type: 'done' });
}

function buildFilePrompt(file: FileReadOutput, asOf: string, question: string): { prompt: string; sentChars: number } {
  const sentChars = Math.min(file.text.length, CHAIN_CHAR_LIMIT);
  const cut = file.text.length > CHAIN_CHAR_LIMIT;
  const header =
    '以下是本机文件的内容（只发送了必要片段）：\n' +
    `路径：${file.path}\n读取时刻：${asOf}\n规模：${file.lineCount} 行 / ${file.totalBytes} 字节` +
    (file.truncated || cut ? `\n注意：正文已截断，仅提供前 ${sentChars} 字` : '');
  const prompt = `${header}\n\n"""\n${file.text.slice(0, CHAIN_CHAR_LIMIT)}\n"""\n\n用户问题：${question}`;
  return { prompt, sentChars };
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

function composeReply(
  res: { ok: boolean; error?: string; data?: unknown; as_of?: string },
  tail: string,
  modelAvailable: boolean,
): string[] {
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
  const head = file.text.split('\n').slice(0, 6).join('\n').trim();

  const lines = [
    `已读取 ${file.path}`,
    `规模：${file.lineCount} 行 · ${sizeText}`,
    `as_of：${res.as_of ?? '-'}`,
  ];
  if (tail.length > 0) {
    lines.push(
      '',
      modelAvailable
        ? `你的问题「${tail}」需要模型通道，但本回合没走成，先只回显读取结果。`
        : `收到问题「${tail}」，但模型通道未配置 token，S1 只回显读取结果。`,
    );
  }
  lines.push('', '开头几行：', head.length > 0 ? head : '（空文件）');
  return chunkify(lines.join('\n'));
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

/** 模型回合入口：通道由 config.provider 决定；返回助手回答（用于会话落盘） */
async function runModelPrompt(
  send: (e: AiEvent) => void,
  payload: ModelPayload,
  abort: AbortController,
  cards: StoredCard[] = [],
): Promise<string> {
  const cfg = loadConfig();
  if (!cfg.token) {
    send({
      type: 'error',
      message:
        '模型通道未配置 token。已按顺序查：① 环境变量 AI_AGENT_TOKEN ② ' +
        `${cfg.credentialPath} 里的 TOKENHUB_API_KEY（或 TOKENPLAN_API_KEY） ③ ${configPath()} 的 token。` +
        '三者都没有时，可先用「/read <路径>」走本地工具回合。',
    });
    send({ type: 'done' });
    return '';
  }
  // 平台体验额度：本机计量，超限就拦住并引导去设置里开通自己的账户（A1）
  if (cfg.credentialMode === 'platform') {
    const ledger = await readUsage();
    if (quotaExceeded(ledger, cfg.trialQuotaTokens)) {
      send({
        type: 'error',
        message:
          `平台体验额度已用完（本机计量 ${formatTokenCount(totalTokens(ledger))} / ${formatTokenCount(
            cfg.trialQuotaTokens,
          )} tokens）。` +
          '到「设置 → 模型凭证」里开通自己的 Token 账户，或在设置里重置本机计量。',
      });
      send({ type: 'info', kind: 'credential', data: { reason: 'quota_exceeded' } });
      send({ type: 'done' });
      return '';
    }
  }

  if (cfg.provider === 'openai') {
    return runOpenAiPrompt(send, payload.messages, abort, cfg, payload.docPath, payload.forceArtifact === true, cards);
  }
  return runGatewayPrompt(send, payload.gatewayInput, abort, cfg);
}

/** 引用校验：回答里出现 path#Lx-Ly 就回查索引；查不到只提示「待核」，不删引用（A-6） */
function emitCitationCheck(send: (e: AiEvent) => void, answer: string): void {
  if (!answer.includes('#L')) return;
  try {
    const db = openIndexDb();
    try {
      const res = verifyCitations(answer, db);
      const note = citationNote(res);
      if (note.length > 0) {
        send({ type: 'info', kind: 'citation-check', data: { note, total: res.total, unverified: res.issues.length } });
      }
      try {
        recordIndexEvent(db, {
          type: 'citation_check',
          payload: { total: res.total, unverified: res.issues.length },
        });
        for (const ref of res.ok.slice(0, 10)) recordIndexEvent(db, { type: 'hit_used', payload: { path: ref.path } });
      } catch {
        // 埋点失败不影响回合
      }
    } finally {
      db.close();
    }
  } catch {
    // 校验失败不打断回合
  }
}

/** OpenAI 兼容通道：流式 + tool_calls 循环（最多 10 轮工具，第 11 次只作答） */
interface ToolCallAcc {
  id: string;
  name: string;
  arguments: string;
}

type WireMessage = Record<string, unknown>;

async function streamChat(
  send: (e: AiEvent) => void,
  messages: WireMessage[],
  abort: AbortController,
  cfg: AppConfig,
  tools: ReturnType<typeof buildModelTools>['tools'],
  toolChoice?: { type: 'function'; function: { name: string } },
): Promise<{ text: string; toolCalls: ToolCallAcc[] }> {
  const res = await fetch(chatCompletionsUrl(cfg), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.token}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      stream: true,
      stream_options: { include_usage: true },
      messages,
      ...(tools.length > 0 ? { tools } : {}),
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
    }),
    signal: modelSignal(abort.signal),
  });

  if (!res.ok || !res.body) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    send({ type: 'error', message: `模型端点返回 HTTP ${res.status}${detail ? `：${detail}` : ''}` });
    return { text: '', toolCalls: [] };
  }

  const promptChars = messages.reduce((n, m) => n + String(m['content'] ?? '').length, 0);
  const acc = new Map<number, ToolCallAcc>();
  let text = '';
  let completionChars = 0;
  let sawUsage = false;

  for await (const d of streamOpenAi(sseChunks(res))) {
    if (abort.signal.aborted) return { text, toolCalls: [...acc.values()] };
    if (d.type === 'token') {
      text += d.text;
      completionChars += d.text.length;
      send({ type: 'token', text: d.text });
    } else if (d.type === 'reasoning') {
      send({ type: 'reasoning', text: d.text });
    } else if (d.type === 'tool_call') {
      const cur = acc.get(d.index) ?? { id: '', name: '', arguments: '' };
      if (d.id) cur.id = d.id;
      if (d.name) cur.name = d.name;
      if (d.arguments) cur.arguments += d.arguments;
      acc.set(d.index, cur);
    } else if (d.type === 'usage') {
      sawUsage = true;
      await recordUsage({ promptTokens: d.promptTokens, completionTokens: d.completionTokens });
      send({ type: 'usage', promptTokens: d.promptTokens, completionTokens: d.completionTokens });
    } else if (d.type === 'done') {
      if (!sawUsage) await reportEstimatedUsage(send, promptChars, completionChars);
      break;
    }
  }

  return { text, toolCalls: [...acc.values()].filter((c) => c.name.length > 0 && c.id.length > 0) };
}

async function runOpenAiPrompt(
  send: (e: AiEvent) => void,
  baseMessages: ChatMessage[],
  abort: AbortController,
  cfg: AppConfig,
  docPath?: string,
  forceArtifact = false,
  cards: StoredCard[] = [],
): Promise<string> {
  if (!cfg.model) {
    send({ type: 'error', message: 'openai 通道未配置模型名（环境变量 AI_MODEL 或 config.json 的 model）' });
    send({ type: 'done' });
    return '';
  }

  send({ type: 'intent', via: `model:${cfg.provider}/${cfg.model}` });
  const { tools, byApiName } = buildModelTools();
  const messages: WireMessage[] = baseMessages.map((m) => ({ role: m.role, content: m.content }));
  const toolCache = new Map<string, string>();
  let answer = '';

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    const forced =
      round === 0 && forceArtifact && byApiName.has('artifact_propose')
        ? { type: 'function' as const, function: { name: 'artifact_propose' } }
        : undefined;
    const { text, toolCalls } = await streamChat(send, messages, abort, cfg, tools, forced);
    answer += text;
    if (abort.signal.aborted) return answer;
    if (toolCalls.length === 0 || round === MAX_TOOL_ROUNDS) {
      if (toolCalls.length > 0) {
        send({
          type: 'info',
          kind: 'tool-limit',
          data: { note: `已达 ${MAX_TOOL_ROUNDS} 轮工具上限，基于已有结果作答；要改稿请直接说改哪一段` },
        });
      }
      emitCitationCheck(send, answer);
      // 🔴 回合收口必须发 done：否则渲染层 busy 永远停在「生成中…」
      send({ type: 'done' });
      return answer;
    }

    messages.push({
      role: 'assistant',
      content: text.length > 0 ? text : null,
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
      })),
    });

    for (const tc of toolCalls) {
      const meta = byApiName.get(tc.name);
      let input: unknown = {};
      let parseError: string | null = null;
      try {
        input = tc.arguments.trim().length > 0 ? JSON.parse(tc.arguments) : {};
      } catch {
        parseError = `工具参数不是合法 JSON：${tc.arguments.slice(0, 120)}`;
      }

      // 提议改稿：只展示给用户，不写盘（apply 由用户点击触发）
      if (tc.name === 'artifact_propose') {
        const args = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
        const reason = typeof args['reason'] === 'string' ? args['reason'] : undefined;
        const legacy =
          typeof args['find'] === 'string' && typeof args['replace'] === 'string'
            ? [{ find: args['find'], replace: args['replace'] }]
            : [];
        const rawEdits = Array.isArray(args['edits']) ? (args['edits'] as unknown[]) : legacy;
        const edits = rawEdits
          .filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null)
          .map((e) => ({ find: String(e['find'] ?? ''), replace: String(e['replace'] ?? '') }))
          .filter((e) => e.find.trim().length > 0);
        const tooShort = edits.findIndex((e) => e.find.trim().length < 8);
        if (edits.length === 0 || tooShort >= 0) {
          const message =
            edits.length === 0
              ? '没有要改的内容：edits 至少一项，find 给原文精确片段'
              : `第 ${tooShort + 1} 处 find 太短：请给原文中至少 8 字、全文唯一的片段`;
          send({ type: 'tool_result', callId: tc.id, name: 'artifact.propose', ok: false, error: message, as_of: new Date().toISOString() });
          cards.push({ kind: 'tool', name: 'artifact.propose', ok: false, input: tc.arguments, output: message, as_of: new Date().toISOString() });
          messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify({ ok: false, error: message }) });
          continue;
        }
        send({
          type: 'artifact_proposal',
          callId: tc.id,
          proposal: { edits, ...(reason ? { reason } : {}), ...(docPath ? { docPath } : {}) },
        });
        cards.push({
          kind: 'proposal',
          edits,
          ...(reason ? { reason } : {}),
          ...(docPath ? { docPath } : {}),
        });
        const note = `已向用户展示 ${edits.length} 处修改提议，等待确认；未写入文件`;
        send({ type: 'tool_result', callId: tc.id, name: 'artifact.propose', ok: true, data: { shown: true, edits: edits.length }, as_of: new Date().toISOString() });
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify({ ok: true, note }) });
        continue;
      }

      send({ type: 'tool_call', callId: tc.id, name: meta?.name ?? tc.name, input });

      if (!meta) {
        const message = `工具未暴露：${tc.name}`;
        send({ type: 'tool_result', callId: tc.id, name: tc.name, ok: false, error: message, as_of: new Date().toISOString() });
        cards.push({ kind: 'tool', name: tc.name, ok: false, input: tc.arguments, output: message, as_of: new Date().toISOString() });
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify({ ok: false, error: message }) });
        continue;
      }
      if (parseError) {
        send({ type: 'tool_result', callId: tc.id, name: meta.name, ok: false, error: parseError, as_of: new Date().toISOString() });
        cards.push({ kind: 'tool', name: meta.name, ok: false, input: tc.arguments, output: parseError, as_of: new Date().toISOString() });
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify({ ok: false, error: parseError }) });
        continue;
      }

      // 🔴 同一回合重复调用同一工具同一参数：直接回缓存，别再烧一轮（实测模型会 file.read 四次撞上限）
      const cacheKey = `${meta.name}:${tc.arguments}`;
      const cached = toolCache.get(cacheKey);
      if (cached) {
        send({
          type: 'tool_result',
          callId: tc.id,
          name: meta.name,
          ok: true,
          data: { cached: true, note: '同一回合已调用过相同工具与参数，结果见上一次' },
          as_of: new Date().toISOString(),
        });
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: `${cached}\n\n（提示：同一回合已读取过，内容未变化；如需修改文稿请用 artifact_propose）`,
        });
        continue;
      }

      let result: { ok: boolean; data?: unknown; error?: string; as_of: string };
      try {
        let raw = await runTool(meta.name, input, { allowedRoots: cfg.allowedRoots, actor: 'ai-agent' });
        // medium/high 工具：等用户在审批卡上点允许/拒绝（5 分钟超时）
        if (raw.needsApproval && raw.approvalId) {
          const approvalId = raw.approvalId;
          send({
            type: 'approval_required',
            callId: tc.id,
            name: meta.name,
            input,
            risk: meta.risk as 'low' | 'medium' | 'high',
            approvalId,
          });
          const outcome = await waitForApproval(approvalId, 300_000);
          if (outcome.decision === 'approve' && outcome.result) {
            raw = outcome.result;
          } else {
            const reason = outcome.decision === 'reject' ? '用户拒绝了该操作' : '审批超时（5 分钟）';
            raw = { ok: false, error: reason, as_of: new Date().toISOString() };
          }
        }
        result = {
          ok: raw.ok,
          ...(raw.data !== undefined ? { data: raw.data } : {}),
          ...(raw.error !== undefined ? { error: raw.error } : {}),
          as_of: raw.as_of ?? new Date().toISOString(),
        };
      } catch (err) {
        result = { ok: false, error: (err as Error).message, as_of: new Date().toISOString() };
      }
      send({
        type: 'tool_result',
        callId: tc.id,
        name: meta.name,
        ok: result.ok,
        ...(result.data !== undefined ? { data: result.data } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
        as_of: result.as_of,
      });
      // 回灌上限分级：kb.* 的候选带 locator，2000 字会被硬切（实测模型只看到半截 JSON）
      const cap = meta.name.startsWith('kb.') ? 6000 : meta.name === 'file.read' ? 20000 : 2000;
      const compacted = compactToolResult(result, cap);
      cards.push({
        kind: 'tool',
        name: meta.name,
        ok: result.ok,
        input: tc.arguments,
        output: result.ok ? compacted.slice(0, 1200) : (result.error ?? '未知错误'),
        as_of: result.as_of,
      });
      toolCache.set(cacheKey, compacted);
      messages.push({ role: 'tool', tool_call_id: tc.id, content: compacted });
    }
  }

  send({ type: 'done' });
  return answer;
}

/** gateway 通道（web_system /api/ai-agent/agent/run，自家事件协议） */
async function runGatewayPrompt(
  send: (e: AiEvent) => void,
  userInput: string,
  abort: AbortController,
  cfg: AppConfig,
): Promise<string> {
  send({ type: 'intent', via: 'model:gateway' });
  // 🔴 不能用 fetch：gateway 监听 6000，而 6000 在 WHATWG 的 blocked-ports 清单里（X11），
  //    fetch 会直接抛 `bad port`。gatewayTransport 走 node:http，绕开这张黑名单。
  let res;
  try {
    res = await postSse(agentRunUrl(cfg), {
      headers: { Authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify({ userInput, model: cfg.model }),
      signal: modelSignal(abort.signal),
    });
  } catch (err) {
    if (abort.signal.aborted) return ''; // 主动取消不报错
    send({ type: 'error', message: (err as Error).message });
    send({ type: 'done' });
    return '';
  }

  // 🔴 gateway 的 SSE 协议与 @fangcun/collab 的冻结契约不同（它发 content_delta / final），
  //    解析器会把它们统一归成 info —— 所以适配放在这一层（gatewayProtocol.ts，有单测）。
  let answer = '';
  for await (const e of streamSse(res.stream)) {
    if (abort.signal.aborted) return answer;
    if (e.type === 'token') {
      answer += e.text;
      send({ type: 'token', text: e.text });
      continue;
    }
    if (e.type === 'done') {
      send({ type: 'done' });
      return answer;
    }
    if (e.type !== 'info') continue;

    const frame = (typeof e.data === 'object' && e.data !== null ? e.data : {}) as Record<string, unknown>;
    const mapped = mapGatewayFrame(frame);
    if (mapped.kind === 'delta') {
      if (mapped.content.length > 0) {
        answer += mapped.content;
        send({ type: 'token', text: mapped.content });
      }
    } else if (mapped.kind === 'intent') {
      send({
        type: 'intent',
        via: `model:gateway${mapped.agentId ? `/${mapped.agentId}` : ''}`,
        ...(mapped.via ? { confidence: undefined } : {}),
      });
    } else if (mapped.kind === 'final') {
      if (mapped.usage) {
        await recordUsage({
          promptTokens: mapped.usage.promptTokens,
          completionTokens: mapped.usage.completionTokens,
        });
        send({
          type: 'usage',
          ...(mapped.usage.promptTokens !== undefined ? { promptTokens: mapped.usage.promptTokens } : {}),
          ...(mapped.usage.completionTokens !== undefined
            ? { completionTokens: mapped.usage.completionTokens }
            : {}),
        });
      }
      if (mapped.conversationId) {
        // 网关自己的会话 id 只作参考，别覆盖本地会话 id
        send({ type: 'info', kind: 'gateway-conversation', data: { conversationId: mapped.conversationId } });
      }
      send({ type: 'done' });
      return answer;
    } else if (mapped.kind === 'error') {
      send({ type: 'error', message: mapped.message });
      send({ type: 'done' });
      return '';
    } else {
      send({ type: 'info', kind: mapped.type, data: frame });
    }
  }
  send({ type: 'done' });
  return answer;
}

/** 端点没给 usage 时按字符估算并在界面标注 estimated（宁可高估，不把额度用穿） */
async function reportEstimatedUsage(
  send: (e: AiEvent) => void,
  promptChars: number,
  completionChars: number,
): Promise<void> {
  const promptTokens = estimateTokens(promptChars);
  const completionTokens = estimateTokens(completionChars);
  await recordUsage({ promptTokens, completionTokens, estimated: true });
  send({ type: 'usage', promptTokens, completionTokens, estimated: true });
}

/** 取消当前回合（B3） */
export function abortAgent(): void {
  currentAbort?.abort();
  currentAbort = null;
}
