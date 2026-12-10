<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { Editor, EditorContent } from '@tiptap/vue-3';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import * as Y from 'yjs';
import { AgentState, reducer, type AgentEvent } from '@collab/core';
import {
  analyzeStyle,
  composeWithStyle,
  docJsonToMarkdown,
  evidenceFromToolResult,
  evidenceToHtml,
  factcheckMarkdown,
  formatDraftLine,
  formatFactcheckMarkdown,
  formatStyleSummary,
  type EvidenceInput,
  type FactcheckResult,
  type StyleProfile,
} from '@scenario/core';
import type { AiEvent, AppStatus, PackSummary, ToolInfo } from '../../shared/types';

interface ChatMessage {
  id: number;
  role: 'user' | 'assistant' | 'reasoning' | 'system' | 'tool' | 'error';
  text: string;
  meta?: string;
  callId?: string;
  /** 工具结果里的完整路径（单独渲染 + 复制按钮） */
  path?: string;
  /** 可作为文章证据的数据块（行情/资金流/公告/检索） */
  evidence?: EvidenceInput;
}

interface SlashCommand {
  cmd: string;
  title: string;
  hint: string;
  /** 选中后回填到输入框的内容（末尾留空格，方便继续打路径） */
  insert: string;
}

/**
 * `/` 命令表。目前只有 read —— 但它不是硬编码的"唯一动作"：
 * 下面还会把工具注册表（tool.list）一起列出来，所以「/ 唤起工具列表」这件事
 * 在新增 data.quote / kb.search 后会自动长出来，不用改这里。
 */
const COMMANDS: SlashCommand[] = [
  {
    cmd: '/read',
    title: '读取本地文件',
    hint: '回车弹系统选择；继续输入路径则直读；路径后加一句问题 = 读完交给模型作答',
    insert: '/read ',
  },
  {
    cmd: '/index',
    title: '建/更新本地索引',
    hint: '格式：/index <目录>；不带目录则用 config.json 的 indexRoots[0]。重复调用只处理内容变化的文件',
    insert: '/index ',
  },
  {
    cmd: '/search',
    title: '检索本地索引',
    hint: '格式：/search <关键词>；返回片段 + 引用坐标（路径#行区间）+ 为什么命中',
    insert: '/search ',
  },
  {
    cmd: '/quote',
    title: '查行情快照',
    hint: '格式：/quote 600309（或 sh600309,sz000001）；结果带来源 / 数据日 / as_of',
    insert: '/quote ',
  },
  {
    cmd: '/flow',
    title: '主力资金 13 关卡',
    hint: '格式：/flow 600309；算 3/5/10/20 日累计 + Acc，给否决理由与 A/B/C/D 分级',
    insert: '/flow ',
  },
  {
    cmd: '/notice',
    title: '公司公告',
    hint: '格式：/notice 600309（列表）或 /notice nos1225686083（全文）；时间按发布时间口径',
    insert: '/notice ',
  },
  {
    cmd: '/dragon',
    title: '龙虎榜',
    hint: '格式：/dragon 002268；可加 --date 2026-12-09。同日多原因不可相加，未上榜是正常结果',
    insert: '/dragon ',
  },
  {
    cmd: '/report',
    title: '研报列表 / 全文',
    hint: '格式：/report 600519（列表）或 /report res849297670589（全文）；评级是卖方观点',
    insert: '/report ',
  },
];

const paletteIndex = ref(0);
const composerEl = ref<HTMLTextAreaElement | null>(null);

/** 只有「/ 开头且还没打空格」时才展开面板；回填 `/read ` 之后自动收起 */
const paletteVisible = computed(() => /^\/\S*$/.test(instruction.value) && filteredCommands.value.length > 0);
const filteredCommands = computed(() => {
  const q = instruction.value.trim().toLowerCase();
  if (q === '/') return COMMANDS;
  return COMMANDS.filter((c) => c.cmd.startsWith(q));
});

async function acceptCommand(item: SlashCommand): Promise<void> {
  instruction.value = item.insert;
  paletteIndex.value = 0;
  // `/read` 采纳后直接弹文件选择：选命令的下一步就是选文件，不想让人再多按一次回车
  if (item.cmd === '/read') {
    await openFilePicker();
    return;
  }
  void nextTick(() => composerEl.value?.focus());
}

/** 弹系统文件选择；选完立刻发起读取回合。取消/失败都要有反馈，不能静默 */
async function openFilePicker(): Promise<void> {
  try {
    const picked = await window.desktopAPI.doc.pickFile();
    if (!picked.ok || !picked.path) {
      if (!('canceled' in picked) || !picked.canceled) push('system', '未选择文件（已取消）');
      else push('system', '已取消选择文件');
      void nextTick(() => composerEl.value?.focus());
      return;
    }
    instruction.value = '';
    await sendInstruction(`/read ${picked.path}`, picked.path);
  } catch (err) {
    push('error', `打开文件选择失败：${(err as Error).message}`);
  }
}

/** 输入框键盘：面板展开时 ↑↓ 选择、Enter/Tab 采纳、Esc 收起；否则 Enter 发送 */
function onComposerKeydown(e: KeyboardEvent): void {
  const list = filteredCommands.value;
  if (paletteVisible.value && list.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      paletteIndex.value = (paletteIndex.value + 1) % list.length;
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      paletteIndex.value = (paletteIndex.value - 1 + list.length) % list.length;
      return;
    }
    if (e.key === 'Tab' || e.key === 'Enter' || e.key === ' ') {
      // 空格也算采纳：打完 /read 顺手按空格＝选文件，符合直觉
      e.preventDefault();
      const item = list[paletteIndex.value];
      if (item) void acceptCommand(item);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      instruction.value = '';
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    void send();
  }
}

/** 复制走主进程剪贴板（打包后是 file:// 页面，navigator.clipboard 未必可用） */
async function copyPath(text: string, key: string): Promise<void> {
  const res = await window.desktopAPI.clipboard.write(text);
  if (!res.ok) return;
  copiedKey.value = key;
  setTimeout(() => {
    if (copiedKey.value === key) copiedKey.value = null;
  }, 1500);
}

/** ④ 真源：本地 Y.Doc（单机免服务；协作 provider 在 V2 再谈） */
const ydoc = new Y.Doc();
const editor = ref<Editor | null>(null);
const instruction = ref('');
const messages = ref<ChatMessage[]>([]);
const status = ref<string>('初始化中…');
const appStatus = ref<AppStatus | null>(null);
const packs = ref<PackSummary[]>([]);
const toolList = ref<ToolInfo[]>([]);
const agentState = ref<AgentState>(AgentState.Idle);
const busy = ref(false);
const chatEl = ref<HTMLElement | null>(null);
/** 当前产物对应文件（完整路径，不截断，可复制） */
const currentFilePath = ref<string | null>(null);
/** 产物 bundle 列表（写作链） */
const bundles = ref<Array<{ name: string; dir: string; path: string; mtime: string; size: number }>>([]);
const currentBundle = ref<string | null>(null);
/** 当前 bundle 的所有稿（升序）；多稿是写作链「可回退」的最小实现 */
const currentDrafts = ref<Array<{ name: string; version: number; path: string; mtime: string; size: number }>>([]);
const currentDraftVersion = ref<number | null>(null);
/** 最近一次事实核查结果（面板展示 + 可插入文章） */
const factcheckResult = ref<FactcheckResult | null>(null);
/** 文风画像（有值时，AI 回合会注入文风约束） */
const styleProfile = ref<StyleProfile | null>(null);
/** 自动保存状态（标题栏可见，别让人猜内容有没有落盘） */
const autosaveAt = ref<string | null>(null);
const autosaveError = ref<string | null>(null);
let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
/** 载入文档时会触发一次 update，别让它立刻回写 */
let loadingDoc = false;
const copiedKey = ref<string | null>(null);

let seq = 0;
let unsub: (() => void) | null = null;
let assistantId: number | null = null;
let reasoningId: number | null = null;

const currentPack = computed(() => packs.value.find((p) => p.active));
/** 产物下拉的选中值按 bundle 目录匹配（当前可能停在 v2，而下拉选项是 v1 的路径） */
const currentBundleSelectValue = computed(() => bundles.value.find((b) => b.dir === currentBundle.value)?.path ?? '');

function push(role: ChatMessage['role'], text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  const msg: ChatMessage = { id: ++seq, role, text, ...extra };
  messages.value.push(msg);
  void scrollChat();
  return msg;
}

function appendReasoning(text: string): void {
  if (reasoningId === null) reasoningId = push('reasoning', '').id;
  const msg = messages.value.find((m) => m.id === reasoningId);
  if (msg) msg.text += text;
  void scrollChat();
}

function appendToken(text: string): void {
  if (assistantId === null) assistantId = push('assistant', '').id;
  const msg = messages.value.find((m) => m.id === assistantId);
  if (msg) msg.text += text;
  void scrollChat();
}

async function scrollChat(): Promise<void> {
  await nextTick();
  const el = chatEl.value;
  if (el) el.scrollTop = el.scrollHeight;
}

function dispatch(e: AgentEvent): void {
  agentState.value = reducer(agentState.value, e);
}

function previewOf(data: unknown): string {
  if (typeof data !== 'object' || data === null) return String(data);
  const d = data as Record<string, unknown>;
  // 行情：一行摘要（含来源 / 数据日 / as_of），比 JSON 好读
  if (typeof d['summary'] === 'string') return String(d['summary']).slice(0, 400);
  // 检索：命中条数 + 首条为什么命中
  if (Array.isArray(d['hits'])) {
    const hits = d['hits'] as Array<Record<string, unknown>>;
    const first = hits[0];
    return `${hits.length} 条命中${first ? ` · 首条：${String(first['why'] ?? '').slice(0, 120)}` : ''}`;
  }
  if (typeof d['preview'] === 'string') {
    const lines = d['preview'].split('\n').slice(0, 4).join('\n');
    return `${String(d['path'] ?? '')} · ${String(d['lineCount'] ?? '?')} 行\n${lines}`;
  }
  return JSON.stringify(d).slice(0, 240);
}

function handleEvent(ev: AiEvent): void {
  switch (ev.type) {
    case 'intent':
      push('system', `意图通道：${ev.via ?? 'unknown'}`);
      break;
    case 'token':
      appendToken(ev.text);
      break;
    case 'reasoning':
      appendReasoning(ev.text);
      break;
    case 'tool_call':
      push('tool', `→ 调用工具 ${ev.name}`, { callId: ev.callId, meta: JSON.stringify(ev.input) });
      break;
    case 'tool_result': {
      const target = messages.value.find((m) => m.callId === ev.callId);
      const head = ev.ok
        ? `← ${ev.name} 成功 · as_of ${ev.as_of}`
        : `← ${ev.name} 失败：${ev.error ?? '未知'} · as_of ${ev.as_of}`;
      const dataPath =
        typeof ev.data === 'object' && ev.data !== null ? (ev.data as Record<string, unknown>)['path'] : undefined;
      const evidence = ev.ok ? evidenceFromToolResult(ev.name, ev.data, ev.as_of) : null;
      if (target) {
        target.text = head;
        target.meta = ev.ok ? previewOf(ev.data) : ev.error;
        if (typeof dataPath === 'string') target.path = dataPath;
        if (evidence) target.evidence = evidence;
      } else {
        push('tool', head, {
          callId: ev.callId,
          ...(typeof dataPath === 'string' ? { path: dataPath } : {}),
          ...(evidence ? { evidence } : {}),
        });
      }
      break;
    }
    case 'approval_required':
      push('system', `需要审批：${ev.name}（risk=${ev.risk}）id=${ev.approvalId}`);
      break;
    case 'citation':
      push('system', `引用：${ev.citation.title ?? ev.citation.docId ?? '未知来源'}`);
      break;
    case 'artifact_candidate':
      push('system', `产物候选：${ev.kind}${ev.title ? ` · ${ev.title}` : ''}`);
      break;
    case 'usage':
      push('system', `用量：prompt ${ev.promptTokens ?? '-'} / completion ${ev.completionTokens ?? '-'}`);
      break;
    case 'error':
      push('error', ev.message);
      busy.value = false;
      agentState.value = AgentState.Idle;
      break;
    case 'info': {
      const note =
        typeof ev.data === 'object' && ev.data !== null ? (ev.data as Record<string, unknown>)['note'] : undefined;
      push('system', typeof note === 'string' ? note : `info:${ev.kind}`);
      break;
    }
    case 'tool':
      push('system', `工具（旧协议）：${ev.name ?? ''}`);
      break;
    case 'done':
      // S1：回合结束直接回 Idle；「接受/落地」审批流（AcceptPending）在 S2 接入
      busy.value = false;
      agentState.value = AgentState.Idle;
      break;
  }
}

onMounted(async () => {
  editor.value = new Editor({
    extensions: [
      // StarterKit 自带 history 与 Yjs 冲突，必须关掉，由 Yjs UndoManager 接管撤销
      StarterKit.configure({ history: false }),
      Collaboration.configure({ document: ydoc }),
    ],
    content: '<p>产物区（真源）：新建文章后在「产物」下拉里切换，编辑会自动保存到 draft-v1.md。</p>',
  });
  editor.value.on('update', () => {
    if (loadingDoc) return;
    scheduleAutosave();
  });

  // 订阅主进程推送的事件；返回取消函数，卸载时调用（防重复订阅）
  unsub = window.desktopAPI.ai.onEvent(handleEvent);

  toolList.value = await window.desktopAPI.tool.list();
  await refreshBundles();
  packs.value = await window.desktopAPI.pack.list();
  appStatus.value = await window.desktopAPI.app.status();
  const tokenText = appStatus.value.tokenPresent ? '已配置' : '未配置（可用 /read 走本地回合）';
  const modelText = `${appStatus.value.provider}${appStatus.value.model ? `/${appStatus.value.model}` : ''}`;
  status.value = `${appStatus.value.aiSource} · 模型通道 ${modelText} · token ${tokenText} · 沙箱 ${appStatus.value.sandboxed ? '开' : '关'} · 工具 ${toolList.value.length}`;
  push('system', 'S1 空壳就位：输入「/read <文件路径>」可跑通「一句话 → 一次工具 → 一条回复」。');
});

onBeforeUnmount(() => {
  unsub?.();
  editor.value?.destroy();
});

async function send(): Promise<void> {
  const text = instruction.value.trim();
  if (!text || busy.value) return;

  // `/read` 不带路径 → 弹系统文件选择，省得手打路径（手打容易把说明文字混进路径）
  if (/^\/read\s*$/.test(text)) {
    await openFilePicker();
    return;
  }

  // 工具类命令直接打工具（kb.index / kb.search / data.*），不走模型回合
  if (/^\/(index|search|quote|flow|notice|dragon|report)\b/.test(text)) {
    instruction.value = '';
    await runToolCommand(text);
    return;
  }

  instruction.value = '';
  await sendInstruction(text);
}

interface SearchHitView {
  path: string;
  snippet: string;
  why: string;
  citation: { locator: string };
}

interface FundFlowView {
  asOf?: string;
  dataEnd?: string | null;
  stale?: boolean;
  days?: number;
  acc?: number | null;
  summary?: string;
  warnings?: string[];
  gate?: { passed?: boolean; veto?: string[]; grade?: string | null; gradeLabel?: string | null; conclusion?: string };
  disclaimer?: string;
}

interface AnnouncementView {
  mode?: 'list' | 'detail';
  asOf?: string;
  count?: number;
  items?: Array<{ id: string; publishedAt: string; title: string }>;
  summary?: string;
  warnings?: string[];
}

interface QuoteOutputView {
  asOf?: string;
  sourceLabel?: string;
  tradeDate?: string | null;
  stale?: boolean;
  summary?: string;
  warnings?: string[];
  quotes?: Array<{ code: string; name: string; price: number | null; changePct: number | null }>;
}

interface DragonView {
  asOf?: string;
  listed?: boolean;
  recordCount?: number;
  records?: Array<{ date: string; netBuyYi: number; reason: string; close?: number | null }>;
  seats?: Array<{ name: string; buyYi: number; sellYi: number; appearances: number }>;
  warnings?: string[];
  summary?: string;
  disclaimer?: string;
}

interface ResearchView {
  mode?: 'list' | 'detail';
  asOf?: string;
  count?: number;
  totalReported?: number | null;
  items?: Array<{ id: string; title: string; institution: string; publishedAt: string; rating: string; typeStr: string }>;
  title?: string;
  publishedAt?: string | null;
  institution?: string;
  bodyChars?: number;
  truncated?: boolean;
  warnings?: string[];
  summary?: string;
  disclaimer?: string;
}

/** `/index` `/search` `/quote`：直接调用已注册工具，结果按可复制路径 / 引用坐标 / 数据时效渲染 */
async function runToolCommand(text: string): Promise<void> {
  push('user', text);
  busy.value = true;
  try {
    if (text.startsWith('/index')) {
      const target = text
        .replace(/^\/index\s*/, '')
        .trim()
        .replace(/^["'“「]+|["'”」]+$/g, '');
      push('tool', `→ 调用工具 kb.index${target ? `：${target}` : '（用 config.json 的 indexRoots）'}`);
      const res = await window.desktopAPI.tool.run({
        name: 'kb.index',
        input: target ? { path: target } : {},
      });
      if (!res.ok) {
        push('error', `索引失败：${res.error ?? '未知原因'}`);
        return;
      }
      const d = res.data as Record<string, unknown> | undefined;
      if (!d) {
        push('error', '索引返回空结果');
        return;
      }
      push(
        'assistant',
        `索引完成：扫描 ${String(d['scanned'])} 个文件 · 新索引 ${String(d['indexed'])} · 未变跳过 ${String(
          d['skipped'],
        )} · 块 ${String(d['chunks'])} · 耗时 ${String(d['durationMs'])}ms${d['truncated'] ? ' · 已达文件上限截断' : ''}`,
        { meta: `引用坐标示例：${String(d['root'])}/<文件>#L10-L18` },
      );
      if (Number(d['unsupported']) > 0) {
        push('system', `docx/pdf/xlsx 共 ${String(d['unsupported'])} 个只记了元数据（正文抽取在 M1）`);
      }
      return;
    }

    if (text.startsWith('/notice')) {
      const arg = text.replace(/^\/notice\s*/, '').trim();
      if (!arg) {
        push('system', '用法：/notice 600309（列表）｜/notice nos1225686083（全文）');
        return;
      }
      const isId = /^nos\d+$/i.test(arg);
      push('tool', `→ 调用工具 data.announcement：${arg}`);
      const res = await window.desktopAPI.tool.run({
        name: 'data.announcement',
        input: isId ? { id: arg } : { code: arg },
      });
      if (!res.ok) {
        push('error', `公告查询失败：${res.error ?? '未知原因'}`);
        return;
      }
      const d = res.data as AnnouncementView | undefined;
      if (!d?.summary) {
        push('error', '公告返回空结果');
        return;
      }
      const noticeEv = evidenceFromToolResult('data.announcement', res.data, res.as_of ?? '');
      push('assistant', d.summary, { meta: `as_of ${d.asOf ?? '-'}`, ...(noticeEv ? { evidence: noticeEv } : {}) });
      if (d.mode === 'list' && d.items?.length) {
        for (const it of d.items.slice(0, 8)) push('tool', `${it.publishedAt} · ${it.title}`, { meta: `id ${it.id}` });
      }
      if (d.warnings?.length) push('system', `注意：${d.warnings.join('；')}`);
      return;
    }

    if (text.startsWith('/dragon')) {
      const arg = text.replace(/^\/dragon\s*/, '').trim();
      if (!arg) {
        push('system', '用法：/dragon 002268（可加 --date 2026-12-09）');
        return;
      }
      const parts = arg.split(/\s+/);
      const code = parts[0] ?? '';
      const dateIdx = parts.indexOf('--date');
      const date = dateIdx >= 0 ? parts[dateIdx + 1] : undefined;
      push('tool', `→ 调用工具 data.dragon：${code}${date ? ` @ ${date}` : ''}`);
      const res = await window.desktopAPI.tool.run({
        name: 'data.dragon',
        input: { code, ...(date ? { date } : {}) },
      });
      if (!res.ok) {
        push('error', `龙虎榜失败：${res.error ?? '未知原因'}`);
        return;
      }
      const d = res.data as DragonView | undefined;
      if (!d?.summary) {
        push('error', '龙虎榜返回空结果');
        return;
      }
      const dragonEv = evidenceFromToolResult('data.dragon', res.data, res.as_of ?? '');
      push('assistant', d.summary, { meta: `as_of ${d.asOf ?? '-'}`, ...(dragonEv ? { evidence: dragonEv } : {}) });
      if (d.listed === false) push('system', '区间内未上龙虎榜：这是正常结果（没触发上榜条件），不是取数失败');
      for (const s of (d.seats ?? []).slice(0, 5)) {
        push('tool', `${s.name}：买 ${s.buyYi} 亿 / 卖 ${s.sellYi} 亿（上榜 ${s.appearances} 次）`);
      }
      push('system', d.disclaimer ?? '龙虎榜为交易所披露口径，不构成投资建议。');
      if (d.warnings?.length) push('system', `注意：${d.warnings.join('；')}`);
      return;
    }

    if (text.startsWith('/report')) {
      const arg = text.replace(/^\/report\s*/, '').trim();
      if (!arg) {
        push('system', '用法：/report 600519（列表）｜/report res849297670589（全文）');
        return;
      }
      const isId = /^res\d+$/i.test(arg);
      push('tool', `→ 调用工具 data.research：${arg}`);
      const res = await window.desktopAPI.tool.run({
        name: 'data.research',
        input: isId ? { id: arg } : { code: arg },
      });
      if (!res.ok) {
        push('error', `研报查询失败：${res.error ?? '未知原因'}`);
        return;
      }
      const d = res.data as ResearchView | undefined;
      if (!d?.summary) {
        push('error', '研报返回空结果');
        return;
      }
      const researchEv = evidenceFromToolResult('data.research', res.data, res.as_of ?? '');
      push('assistant', d.summary, { meta: `as_of ${d.asOf ?? '-'}`, ...(researchEv ? { evidence: researchEv } : {}) });
      if (d.mode === 'list') {
        for (const it of (d.items ?? []).slice(0, 8)) {
          push('tool', `${it.publishedAt || '未知日期'} · ${it.institution || '机构未知'}${it.rating ? ` · ${it.rating}` : ''}\n${it.title}`, {
            meta: `id ${it.id}`,
          });
        }
      } else {
        push(
          'system',
          `正文 ${d.bodyChars ?? 0} 字${d.truncated ? `（已截断到 ${(d.summary ?? '').length} 字级别，需要完整段落可以按 ID 再取）` : ''}`,
        );
      }
      push('system', d.disclaimer ?? '研报评级是卖方观点，不构成投资建议。');
      if (d.warnings?.length) push('system', `注意：${d.warnings.join('；')}`);
      return;
    }

    if (text.startsWith('/flow')) {
      const code = text.replace(/^\/flow\s*/, '').trim();
      if (!code) {
        push('system', '用法：/flow 600309');
        return;
      }
      push('tool', `→ 调用工具 data.fundflow：${code}`);
      const res = await window.desktopAPI.tool.run({ name: 'data.fundflow', input: { code } });
      if (!res.ok) {
        push('error', `资金流失败：${res.error ?? '未知原因'}`);
        return;
      }
      const d = res.data as FundFlowView | undefined;
      if (!d?.summary) {
        push('error', '资金流返回空结果');
        return;
      }
      const flowEv = evidenceFromToolResult('data.fundflow', res.data, res.as_of ?? '');
      push('assistant', d.summary, { meta: `as_of ${d.asOf ?? '-'}`, ...(flowEv ? { evidence: flowEv } : {}) });
      if (d.gate && d.gate.passed === false && d.gate.veto?.length) {
        for (const v of d.gate.veto) push('system', `⛔ ${v}`);
      }
      if (d.gate?.grade === 'C' || d.gate?.grade === 'D') push('system', `⚠️ 等级 ${d.gate.gradeLabel ?? d.gate.grade}：只观察，不构成推荐`);
      push('system', d.disclaimer ?? '以上是规则计算结果，不构成投资建议。');
      if (d.warnings?.length) push('system', `注意：${d.warnings.join('；')}`);
      return;
    }

    if (text.startsWith('/quote')) {
      const codes = text.replace(/^\/quote\s*/, '').trim();
      if (!codes) {
        push('system', '用法：/quote 600309（指数写 sh000001）');
        return;
      }
      push('tool', `→ 调用工具 data.quote：${codes}`);
      const res = await window.desktopAPI.tool.run({ name: 'data.quote', input: { codes } });
      if (!res.ok) {
        push('error', `行情失败：${res.error ?? '未知原因'}`);
        return;
      }
      const d = res.data as QuoteOutputView | undefined;
      if (!d?.quotes?.length) {
        push('error', `没有取到行情（${d?.warnings?.join('；') ?? '接口无数据'}）`);
        return;
      }
      // 数据时效是硬要求：摘要里已经带来源/数据日/as_of，stale 再单独提醒一次
      const quoteEv = evidenceFromToolResult('data.quote', res.data, res.as_of ?? '');
      push('assistant', d.summary ?? `${d.quotes.length} 条行情`, {
        meta: `as_of ${d.asOf ?? '-'}`,
        ...(quoteEv ? { evidence: quoteEv } : {}),
      });
      if (d.stale) push('system', `⚠️ 数据日 ${d.tradeDate ?? '未知'} 不是今天，按「数据时效」口径使用`);
      if (d.warnings?.length) push('system', `注意：${d.warnings.join('；')}`);
      return;
    }

    const query = text.replace(/^\/search\s*/, '').trim();
    if (!query) {
      push('system', '用法：/search <关键词>，例：/search 净息差');
      return;
    }
    const res = await window.desktopAPI.tool.run({ name: 'kb.search', input: { query } });
    if (!res.ok) {
      push('error', `检索失败：${res.error ?? '未知原因'}`);
      return;
    }
    const d = res.data as { hits?: SearchHitView[]; note?: string; tookMs?: number; asOf?: string } | undefined;
    const hits = d?.hits ?? [];
    if (hits.length === 0) {
      push('assistant', `没有命中「${query}」${d?.note ? `：${d.note}` : ''}`);
      return;
    }
    const searchEv = evidenceFromToolResult('kb.search', res.data, res.as_of ?? '');
    push('assistant', `命中 ${hits.length} 条（${d?.tookMs ?? 0}ms）`, {
      meta: `索引 as_of ${d?.asOf ?? '-'}`,
      ...(searchEv ? { evidence: searchEv } : {}),
    });
    for (const h of hits.slice(0, 8)) {
      push('tool', `${h.snippet}\n为什么：${h.why}`, { path: h.path, meta: h.citation.locator });
    }
  } catch (err) {
    push('error', `命令执行失败：${(err as Error).message}`);
  } finally {
    busy.value = false;
  }
}

async function sendInstruction(text: string, pickedPath?: string): Promise<void> {
  push('user', text);
  if (pickedPath) push('system', `已选择文件：${pickedPath}`);
  assistantId = null;
  reasoningId = null;
  busy.value = true;
  dispatch({ type: 'AI_SUBMIT' });
  // 文风注入：只在 AI 回合加约束；工具命令走 runToolCommand，不经过这里
  const instruction = styleProfile.value ? composeWithStyle(text, styleProfile.value) : text;
  if (styleProfile.value) push('system', `文风注入：开（${styleProfile.value.avgSentenceChars} 字/句为基准）`);
  await window.desktopAPI.ai.run({
    instruction,
    docSnapshot: editor.value?.getText() ?? '',
    ...(currentPack.value ? { packId: currentPack.value.id } : {}),
  });
}

async function abortTurn(): Promise<void> {
  await window.desktopAPI.ai.abort();
  busy.value = false;
  agentState.value = AgentState.Idle;
}

function toHtml(text: string): string {
  return text
    .split('\n')
    .map((line) => `<p>${line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`)
    .join('');
}

async function openDoc(): Promise<void> {
  const res = await window.desktopAPI.doc.open();
  if (!res.ok || res.content === undefined) return;
  editor.value?.commands.setContent(toHtml(res.content));
  currentFilePath.value = res.path ?? null;
  status.value = `已载入：${res.path ?? '(未知路径)'}`;
}

/** 编辑器 → Markdown（保存/自动保存共用；不能用 getText，会把标题列表压平） */
function currentMarkdown(): string {
  return docJsonToMarkdown(editor.value?.getJSON() ?? null);
}

/** 防抖自动保存：有当前草稿文件就写，没文件（占位态）就不写，避免在产物目录外落文件 */
function scheduleAutosave(): void {
  if (!currentFilePath.value) return;
  if (autosaveTimer) clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    void autosaveNow();
  }, 800);
}

async function autosaveNow(): Promise<void> {
  const target = currentFilePath.value;
  if (!target || !editor.value) return;
  try {
    const res = await window.desktopAPI.doc.save({ path: target, content: currentMarkdown() });
    if (res.ok) {
      autosaveAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      autosaveError.value = null;
    } else {
      autosaveError.value = res.error ?? '自动保存失败';
    }
  } catch (err) {
    autosaveError.value = (err as Error).message;
  }
}

/** 刷新产物列表（只列有 04-article/draft-v1.md 的 bundle） */
async function refreshBundles(): Promise<void> {
  try {
    bundles.value = await window.desktopAPI.doc.bundleList();
  } catch {
    bundles.value = [];
  }
}

/** 新建文章：在产物目录落一个 bundle（manifest + 草稿），并把草稿载入编辑器 */
async function newArticle(): Promise<void> {
  const task = (instruction.value.trim() || '未命名研究').slice(0, 60);
  const res = await window.desktopAPI.doc.bundleNew({ task });
  if (!res.ok || !res.path || res.content === undefined) {
    push('error', `新建文章失败：${res.error ?? '未知原因'}`);
    return;
  }
  instruction.value = '';
  loadingDoc = true;
  editor.value?.commands.setContent(mdToHtml(res.content));
  setTimeout(() => {
    loadingDoc = false;
  }, 0);
  currentFilePath.value = res.path;
  currentBundle.value = res.dir ?? null;
  currentDraftVersion.value = versionOfPath(res.path);
  await refreshDrafts();
  status.value = `新建产物：${res.dir ?? res.path}`;
  push('system', `已新建产物 bundle：${res.dir ?? ''}（草稿 ${res.path}）`);
  await refreshBundles();
}

/** 打开某稿；preferLatest=true 时若该 bundle 有更新版本则自动跳到最新（点「产物」下拉时的默认行为） */
async function openBundle(path: string, preferLatest = true): Promise<void> {
  const res = await window.desktopAPI.doc.bundleOpen({ path });
  if (!res.ok || res.content === undefined) {
    push('error', `打开产物失败：${res.error ?? '未知原因'}`);
    return;
  }
  loadingDoc = true;
  editor.value?.commands.setContent(mdToHtml(res.content));
  setTimeout(() => {
    loadingDoc = false;
  }, 0);
  currentFilePath.value = res.path ?? null;
  currentBundle.value = res.path ? res.path.split('/04-article/')[0] : null;
  currentDraftVersion.value = versionOfPath(res.path ?? null);
  await refreshDrafts();
  const latest = currentDrafts.value[currentDrafts.value.length - 1];
  if (preferLatest && latest && latest.path !== res.path) {
    await openBundle(latest.path, false);
    return;
  }
  status.value = `已载入产物：${res.path ?? ''}${currentDraftVersion.value ? `（v${currentDraftVersion.value}）` : ''}`;
}

/** `…/04-article/draft-v2.md` → 2 */
function versionOfPath(p: string | null): number | null {
  const m = /draft-v(\d+)\.md$/i.exec(p ?? '');
  return m ? Number(m[1]) : null;
}

/** 刷新当前 bundle 的稿列表（没有 bundle 就清空，不显示上一篇文章的稿） */
async function refreshDrafts(dir = currentBundle.value): Promise<void> {
  if (!dir) {
    currentDrafts.value = [];
    return;
  }
  try {
    const res = await window.desktopAPI.doc.draftList({ dir });
    currentDrafts.value = res.ok && res.drafts ? res.drafts : [];
  } catch {
    currentDrafts.value = [];
  }
}

/**
 * 另存新稿：先把当前编辑内容落盘（否则新稿会拿到上一次自动保存的旧内容），
 * 再让主进程 +1 版。稿号只增，旧稿不动。
 */
async function newDraftVersion(): Promise<void> {
  const dir = currentBundle.value;
  if (!dir) {
    push('system', '当前内容还不是产物 bundle：先点「新建文章」，再从那里另存新稿');
    return;
  }
  await autosaveNow();
  const seeded = currentFilePath.value?.includes('/04-article/')
    ? currentFilePath.value.split('/04-article/')[1]
    : undefined;
  const res = await window.desktopAPI.doc.draftNew({
    dir,
    content: currentMarkdown(),
    ...(seeded ? { seededFrom: `04-article/${seeded}` } : {}),
  });
  if (!res.ok || !res.path) {
    push('error', `另存新稿失败：${res.error ?? '未知原因'}`);
    return;
  }
  currentFilePath.value = res.path;
  currentDraftVersion.value = res.version ?? versionOfPath(res.path);
  await refreshDrafts();
  await refreshBundles();
  status.value = `新稿 v${res.version ?? '?'}：${res.path}`;
  push('system', `已另存为新稿 v${res.version ?? '?'}（旧稿保留，可在产物下拉里切回）：${res.path}`);
}

async function switchDraft(path: string): Promise<void> {
  if (!path || path === currentFilePath.value) return;
  await openBundle(path, false);
}

/** 事实核查：论断 → 证据块映射（纯本地，不调模型、不出网） */
function runFactcheck(): void {
  const result = factcheckMarkdown(currentMarkdown());
  factcheckResult.value = result;
  push('system', result.summary);
  for (const c of result.checks.filter((x) => x.status === 'unsupported').slice(0, 5)) {
    push('system', `❌ 无来源：${c.claim.text}\n   ${c.why}`);
  }
  if (result.total === 0) {
    push('system', '提示：正文里没有带单位的数字，也没有判据句 → 核查不到东西（这不是通过）。');
  }
}

/** 把核查结果作为一节插到文章末尾（随自动保存落盘） */
function insertFactcheck(): void {
  const result = factcheckResult.value;
  if (!result || !editor.value) return;
  const end = editor.value.state.doc.content.size;
  editor.value.chain().focus().insertContentAt(end, mdToHtml(formatFactcheckMarkdown(result))).run();
  push('system', '已把事实核查结果插入文章末尾（会随自动保存落盘）');
}

/** 文风画像：样本不足时不当作有画像（避免注入一堆 0 指标） */
function captureStyle(): void {
  const profile = analyzeStyle(currentMarkdown());
  push('system', formatStyleSummary(profile));
  if (profile.chars < 120) {
    styleProfile.value = null;
    push('system', '样本不足 120 字：先写够一段，再点「文风画像」。');
    return;
  }
  styleProfile.value = profile;
  push('system', '文风注入已开：下一条 AI 指令会带上这组写作约束（工具命令不受影响）。');
}

function clearStyle(): void {
  styleProfile.value = null;
  push('system', '文风注入已关闭');
}

/** 数据证据 → 插到产物区末尾（带来源与 as_of，不改写原文） */
function insertEvidence(msg: ChatMessage): void {
  if (!msg.evidence || !editor.value) return;
  const html = evidenceToHtml(msg.evidence);
  const end = editor.value.state.doc.content.size;
  editor.value.chain().focus().insertContentAt(end, html).run();
  push('system', `已插入证据（${msg.evidence.kind}，as_of ${msg.evidence.asOf}）`);
}

/** 极简 markdown → HTML（标题/列表/引用/段落），产物区够用即可 */
function mdToHtml(md: string): string {
  const esc = (t: string): string => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return md
    .split('\n')
    .map((line) => {
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) return `<h${h[1].length}>${esc(h[2])}</h${h[1].length}>`;
      if (/^\s*[-*]\s+/.test(line)) return `<ul><li>${esc(line.replace(/^\s*[-*]\s+/, ''))}</li></ul>`;
      if (/^>\s?/.test(line)) return `<blockquote><p>${esc(line.replace(/^>\s?/, ''))}</p></blockquote>`;
      return line.trim().length === 0 ? '<p></p>' : `<p>${esc(line)}</p>`;
    })
    .join('');
}

async function saveDoc(): Promise<void> {
  if (!editor.value) return;
  const res = await window.desktopAPI.doc.save({
    ...(currentFilePath.value ? { path: currentFilePath.value } : {}),
    content: currentMarkdown(),
  });
  if (res.ok) {
    status.value = `已保存：${res.path ?? '(未指定路径)'}`;
    if (res.path) currentFilePath.value = res.path;
    return;
  }
  if (res.canceled) {
    status.value = '已取消保存';
    return;
  }
  // F5：越界写返回 path_denied，必须让人看见，不能静默
  status.value = `保存被拒（${res.code ?? 'error'}）：${res.error ?? '未知原因'}`;
  push('error', `保存被拒（${res.code ?? 'error'}）：${res.error ?? '未知原因'}`);
}
</script>

<template>
  <div class="app">
    <header class="topbar">
      <div class="brand">
        <span class="logo">场景舱</span>
        <span class="sub">ScenarioDesk</span>
      </div>
      <div class="pack">
        <label>场景</label>
        <select :value="currentPack?.id ?? ''">
          <option v-for="p in packs" :key="p.id" :value="p.id">{{ p.name }} · v{{ p.version }}</option>
        </select>
        <span class="tools">工具 {{ toolList.length }}：{{ toolList.map((t) => t.name).join(' / ') || '—' }}</span>
      </div>
      <div class="actions">
        <span v-if="autosaveError" class="autosave bad">自动保存失败</span>
        <span v-else-if="autosaveAt" class="autosave ok">已自动保存 {{ autosaveAt }}</span>
        <button data-action="new-article" @click="newArticle">新建文章</button>
        <select
          class="bundle-picker"
          :value="currentBundleSelectValue"
          @change="openBundle(($event.target as HTMLSelectElement).value)"
        >
          <option value="">产物（{{ bundles.length }}）</option>
          <option v-for="b in bundles" :key="b.path" :value="b.path">{{ b.name }}</option>
        </select>
        <select
          v-if="currentDrafts.length > 0"
          class="bundle-picker draft-picker"
          data-action="draft-picker"
          :value="currentFilePath ?? ''"
          @change="switchDraft(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="d in currentDrafts" :key="d.path" :value="d.path">
            v{{ d.version }}{{ d.version === currentDraftVersion ? '（当前）' : '' }}
          </option>
        </select>
        <button class="ghost" data-action="new-draft" :disabled="!currentBundle" @click="newDraftVersion">另存新稿</button>
        <button @click="openDoc">打开文本</button>
        <button @click="saveDoc">保存产物</button>
        <button class="ghost" @click="abortTurn">取消回合</button>
      </div>
    </header>

    <main class="body">
      <section class="chat">
        <div ref="chatEl" class="messages">
          <div v-for="m in messages" :key="m.id" class="msg" :class="m.role">
            <div class="role">{{ m.role }}</div>
            <div class="text">{{ m.text }}</div>
            <div v-if="m.path" class="pathrow">
              <code class="filepath">{{ m.path }}</code>
              <button class="mini" @click="copyPath(m.path, `msg-${m.id}`)">
                {{ copiedKey === `msg-${m.id}` ? '已复制' : '复制' }}
              </button>
            </div>
            <div v-if="m.evidence" class="evidence-row">
              <span class="ev-tag">证据 · {{ m.evidence.kind }} · as_of {{ m.evidence.asOf }}</span>
              <button class="mini" data-action="insert-evidence" @click="insertEvidence(m)">插入到文章</button>
            </div>
            <pre v-if="m.meta" class="meta">{{ m.meta }}</pre>
          </div>
        </div>
        <div class="composer" :data-busy="busy ? '1' : '0'">
          <div v-if="paletteVisible" class="palette">
            <div class="palette-group">命令</div>
            <button
              v-for="(c, i) in filteredCommands"
              :key="c.cmd"
              class="palette-item"
              :class="{ active: i === paletteIndex }"
              @mousedown.prevent="acceptCommand(c)"
            >
              <code class="p-cmd">{{ c.cmd }}</code>
              <span class="p-title">{{ c.title }}</span>
              <span class="p-hint">{{ c.hint }}</span>
            </button>
            <template v-if="toolList.length > 0">
              <div class="palette-group">已注册工具（模型可调）</div>
              <div v-for="t in toolList" :key="t.name" class="palette-tool">
                <code class="p-cmd">{{ t.name }}</code>
                <span class="p-hint">{{ t.title }} · risk={{ t.risk }}</span>
              </div>
            </template>
            <div class="palette-foot">↑↓ 选择 · Enter/空格 采纳（/read 会直接弹文件选择）· Esc 清空</div>
          </div>
          <textarea
            ref="composerEl"
            v-model="instruction"
            rows="2"
            placeholder="例：打一个 / 看命令与工具　/read（弹窗选文件）　或直接提问"
            @keydown="onComposerKeydown"
          />
          <button :disabled="busy" @click="send">{{ busy ? '生成中…' : '发送' }}</button>
        </div>
      </section>

      <section class="workspace">
        <div class="pane-head">
          <span class="pane-title">产物区（真源 · Y.Doc）</span>
          <span v-if="currentDraftVersion" class="draft-tag">v{{ currentDraftVersion }}</span>
          <div v-if="currentFilePath" class="filebar">
            <code class="filepath">{{ currentFilePath }}</code>
            <button class="mini" @click="copyPath(currentFilePath, 'pane')">
              {{ copiedKey === 'pane' ? '已复制' : '复制路径' }}
            </button>
          </div>
          <button class="mini" data-action="factcheck" @click="runFactcheck">事实核查</button>
          <button class="mini" data-action="style" @click="captureStyle">文风画像</button>
          <button v-if="styleProfile" class="mini warn" data-action="style-off" @click="clearStyle">文风注入：开 ×</button>
        </div>
        <div v-if="factcheckResult" class="factcheck-bar">
          <span class="fc-summary">{{ factcheckResult.summary }}</span>
          <button class="mini" data-action="insert-factcheck" @click="insertFactcheck">插入核查结果</button>
          <button class="mini" @click="factcheckResult = null">关闭</button>
        </div>
        <EditorContent :editor="editor" class="editor" />
      </section>
    </main>

    <footer class="statusbar">
      <span class="dot" :class="{ busy }" />
      <span>{{ status }}</span>
      <span class="sep">|</span>
      <span>回合状态：{{ agentState }}</span>
      <span class="spacer" />
      <span v-if="appStatus">config：{{ appStatus.configPath }}</span>
    </footer>
  </div>
</template>

<style>
html,
body,
#app {
  height: 100%;
  margin: 0;
}
body {
  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Helvetica Neue', sans-serif;
  color: #1a1a1f;
  background: #ffffff;
}
</style>

<style scoped>
:root {
  --brand: #f97316;
  --accent: #0ea5a4;
  --muted: #6b7280;
}
.app {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.topbar {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 10px 16px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.08);
  background: #fff;
}
.brand .logo {
  font-weight: 700;
  font-size: 16px;
}
.brand .sub {
  margin-left: 6px;
  color: #6b7280;
  font-size: 12px;
}
.pack {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: #6b7280;
}
.pack select {
  font-size: 12px;
  padding: 2px 6px;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 6px;
  background: #fff;
}
.tools {
  color: #9ca3af;
}
.actions {
  margin-left: auto;
  display: flex;
  gap: 8px;
}
button {
  padding: 6px 12px;
  font-size: 12px;
  border-radius: 6px;
  border: 1px solid #f97316;
  background: #f97316;
  color: #fff;
  cursor: pointer;
}
button:disabled {
  opacity: 0.6;
  cursor: default;
}
button.ghost {
  background: #fff;
  color: #f97316;
}
.body {
  flex: 1;
  display: flex;
  min-height: 0;
}
.chat {
  width: 46%;
  min-width: 380px;
  display: flex;
  flex-direction: column;
  border-right: 1px solid rgba(0, 0, 0, 0.08);
}
.messages {
  flex: 1;
  overflow: auto;
  padding: 12px 16px;
}
.msg {
  margin-bottom: 10px;
  font-size: 13px;
  line-height: 1.6;
}
.msg .role {
  font-size: 11px;
  color: #9ca3af;
  text-transform: uppercase;
  margin-bottom: 2px;
}
.msg.user .text {
  background: #fff7ed;
  border-radius: 8px;
  padding: 8px 10px;
  white-space: pre-wrap;
}
.msg.assistant .text {
  white-space: pre-wrap;
}
.msg.system .text,
.msg.tool .text {
  color: #0ea5a4;
  font-size: 12px;
}
.msg.error .text {
  color: #dc2626;
  font-size: 12px;
}
.msg.reasoning .text {
  color: #9ca3af;
  font-size: 12px;
  font-style: italic;
}
.meta {
  margin: 4px 0 0;
  padding: 6px 8px;
  background: #f9fafb;
  border: 1px solid rgba(0, 0, 0, 0.06);
  border-radius: 6px;
  font-size: 11px;
  color: #6b7280;
  white-space: pre-wrap;
}
.composer {
  position: relative;
  display: flex;
  gap: 8px;
  padding: 10px 16px;
  border-top: 1px solid rgba(0, 0, 0, 0.08);
}
.autosave {
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 4px;
}
.autosave.ok {
  color: #0b6b6a;
  background: #f0fbfa;
}
.autosave.bad {
  color: #b42318;
  background: #fef3f2;
}

.bundle-picker {
  max-width: 200px;
  padding: 4px 6px;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 6px;
  background: #fff;
  font-size: 12px;
}

.draft-picker {
  max-width: 110px;
}

.draft-tag {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 4px;
  background: #f0fbfa;
  color: #0b6b6a;
  font-size: 11px;
}

.factcheck-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 16px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
  background: #fafafa;
  font-size: 11px;
  color: #374151;
}

.fc-summary {
  flex: 1;
  min-width: 0;
}

.mini.warn {
  border-color: rgba(14, 165, 164, 0.5);
  color: #0b6b6a;
  background: #f0fbfa;
}

.evidence-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  padding: 6px 8px;
  border-left: 3px solid #0ea5a4;
  background: #f6fbfb;
  border-radius: 4px;
}

.ev-tag {
  font-size: 11px;
  color: #0b6b6a;
}

.palette {
  position: absolute;
  left: 16px;
  right: 16px;
  bottom: 100%;
  margin-bottom: 6px;
  background: #fff;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.1);
  padding: 6px;
  max-height: 260px;
  overflow: auto;
  z-index: 10;
}
.palette-group {
  padding: 4px 8px;
  font-size: 10px;
  letter-spacing: 0.04em;
  color: #9ca3af;
  text-transform: uppercase;
}
.palette-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  text-align: left;
  padding: 6px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #1a1a1f;
  cursor: pointer;
}
.palette-item.active,
.palette-item:hover {
  background: #fff7ed;
}
.palette-tool {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 4px 8px;
  font-size: 12px;
  color: #6b7280;
}
.p-cmd {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  color: #f97316;
  flex-shrink: 0;
}
.p-title {
  font-size: 12px;
  flex-shrink: 0;
}
.p-hint {
  font-size: 11px;
  color: #9ca3af;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.palette-foot {
  padding: 6px 8px 2px;
  font-size: 10px;
  color: #d1d5db;
  border-top: 1px solid rgba(0, 0, 0, 0.05);
  margin-top: 4px;
}
.composer textarea {
  flex: 1;
  resize: none;
  padding: 8px 10px;
  font-size: 13px;
  font-family: inherit;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 8px;
  outline: none;
}
.composer textarea:focus {
  border-color: #f97316;
}
.workspace {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.pane-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 16px;
  font-size: 12px;
  color: #6b7280;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
}
.pane-title {
  flex-shrink: 0;
}
.filebar,
.pathrow {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}
.filebar {
  flex: 1;
}
.pathrow {
  margin-top: 6px;
}
.filepath {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  line-height: 1.5;
  color: #374151;
  background: #f9fafb;
  border: 1px solid rgba(0, 0, 0, 0.06);
  border-radius: 4px;
  padding: 2px 6px;
  min-width: 0;
  white-space: normal;
  word-break: break-all;
  user-select: all;
}
.mini {
  flex-shrink: 0;
  padding: 2px 8px;
  font-size: 11px;
  border-radius: 4px;
  border: 1px solid rgba(249, 115, 22, 0.4);
  background: #fff;
  color: #f97316;
}
.editor {
  flex: 1;
  overflow: auto;
  padding: 16px 20px;
  font-size: 14px;
  line-height: 1.8;
}
.editor :deep(.ProseMirror) {
  outline: none;
  min-height: 100%;
}
.statusbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 16px;
  font-size: 11px;
  color: #6b7280;
  border-top: 1px solid rgba(0, 0, 0, 0.08);
  background: #fafafa;
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #0ea5a4;
}
.dot.busy {
  background: #f97316;
}
.sep {
  color: #d1d5db;
}
.spacer {
  flex: 1;
}
</style>
