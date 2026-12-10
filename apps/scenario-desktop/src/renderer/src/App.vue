<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { Editor, EditorContent } from '@tiptap/vue-3';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import * as Y from 'yjs';
import { AgentState, reducer, type AgentEvent } from '@collab/core';
import type { AiEvent, AppStatus, PackSummary, ToolInfo } from '../../shared/types';

interface ChatMessage {
  id: number;
  role: 'user' | 'assistant' | 'reasoning' | 'system' | 'tool' | 'error';
  text: string;
  meta?: string;
  callId?: string;
  /** 工具结果里的完整路径（单独渲染 + 复制按钮） */
  path?: string;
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
const copiedKey = ref<string | null>(null);

let seq = 0;
let unsub: (() => void) | null = null;
let assistantId: number | null = null;
let reasoningId: number | null = null;

const currentPack = computed(() => packs.value.find((p) => p.active));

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
      if (target) {
        target.text = head;
        target.meta = ev.ok ? previewOf(ev.data) : ev.error;
        if (typeof dataPath === 'string') target.path = dataPath;
      } else {
        push('tool', head, { callId: ev.callId, ...(typeof dataPath === 'string' ? { path: dataPath } : {}) });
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
    content: '<p>产物区（真源）：S1 只放占位文档，场景工作区改版在 S2。</p>',
  });

  // 订阅主进程推送的事件；返回取消函数，卸载时调用（防重复订阅）
  unsub = window.desktopAPI.ai.onEvent(handleEvent);

  toolList.value = await window.desktopAPI.tool.list();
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
    const picked = await window.desktopAPI.doc.pickFile();
    if (!picked.ok || !picked.path) return;
    instruction.value = '';
    await sendInstruction(`/read ${picked.path}`, picked.path);
    return;
  }

  instruction.value = '';
  await sendInstruction(text);
}

async function sendInstruction(text: string, pickedPath?: string): Promise<void> {
  push('user', text);
  if (pickedPath) push('system', `已选择文件：${pickedPath}`);
  assistantId = null;
  reasoningId = null;
  busy.value = true;
  dispatch({ type: 'AI_SUBMIT' });
  await window.desktopAPI.ai.run({
    instruction: text,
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

async function saveDoc(): Promise<void> {
  if (!editor.value) return;
  const res = await window.desktopAPI.doc.save({ content: editor.value.getText() });
  if (res.ok) status.value = `已保存：${res.path ?? '(未指定路径)'}`;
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
            <pre v-if="m.meta" class="meta">{{ m.meta }}</pre>
          </div>
        </div>
        <div class="composer">
          <textarea
            v-model="instruction"
            rows="2"
            placeholder="例：/read（弹窗选文件）　/read ~/notes/600519.md（指定路径）　或直接提问"
            @keydown.enter.exact.prevent="send"
          />
          <button :disabled="busy" @click="send">{{ busy ? '生成中…' : '发送' }}</button>
        </div>
      </section>

      <section class="workspace">
        <div class="pane-head">
          <span class="pane-title">产物区（真源 · Y.Doc）</span>
          <div v-if="currentFilePath" class="filebar">
            <code class="filepath">{{ currentFilePath }}</code>
            <button class="mini" @click="copyPath(currentFilePath, 'pane')">
              {{ copiedKey === 'pane' ? '已复制' : '复制路径' }}
            </button>
          </div>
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
  display: flex;
  gap: 8px;
  padding: 10px 16px;
  border-top: 1px solid rgba(0, 0, 0, 0.08);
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
