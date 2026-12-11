<script setup lang="ts">
import { nextTick, ref } from 'vue';

/**
 * 对话消息列表（从 App.vue 拆出，spec fangcun-shell FR-10「单文件 ≤600 行」）。
 *
 * 边界：只画「消息 + 空态 + 折叠提示」，**不含**输入框/选区条/改稿卡/撤销条（那些还在 App）。
 * 渲染辅助（mdHtml / cardStatusLabel）与动作（copyPath / decideApproval / insertEvidence / retryLast）
 * 由父组件以函数 props 传入 —— 组件不持有业务状态，避免拆完出现两份真相。
 */
export interface ChatMessageLike {
  id: number;
  role: string;
  text: string;
  meta?: string;
  path?: string;
  evidence?: {
    kind: string;
    source: string;
    summary: string;
    dataTime?: string | null;
    asOf: string;
  };
  card?: { title: string; status: 'running' | 'ok' | 'fail'; input?: string; output?: string; asOf?: string };
  proposal?: { edits: Array<{ find: string; replace: string }>; reason?: string };
  approvalId?: string;
  approvalRisk?: string;
  approvalDecision?: 'approved' | 'rejected';
  retryable?: boolean;
}

const props = defineProps<{
  messages: ChatMessageLike[];
  hiddenCount: number;
  totalCount: number;
  expanded: boolean;
  foldLimit: number;
  copiedKey: string;
  hasToken: boolean;
  mdHtml: (m: ChatMessageLike) => string;
  cardStatusLabel: (status: string) => string;
  copyPath: (path: string, key: string) => void;
  decideApproval: (m: ChatMessageLike, decision: 'approve' | 'reject') => void;
  insertEvidence: (m: ChatMessageLike) => void;
  retryLast: () => void;
}>();

const emit = defineEmits<{
  (e: 'new-article'): void;
  (e: 'open-doc'): void;
  (e: 'quick-command', cmd: string): void;
  (e: 'open-settings'): void;
  (e: 'unfold'): void;
  (e: 'collapse'): void;
}>();

const messagesEl = ref<HTMLElement | null>(null);

/** 父组件滚到底用（原来直接拿 DOM 的 chatEl） */
async function scrollToBottom(): Promise<void> {
  await nextTick();
  const el = messagesEl.value;
  if (el) el.scrollTop = el.scrollHeight;
}

defineExpose({ scrollToBottom });
</script>

<template>
  <div ref="messagesEl" class="messages" data-action="chat-messages">
    <div v-if="props.messages.length === 0" class="welcome">
      <h1>今天写点什么？</h1>
      <p>对话取证 → 插入产物 → 成稿。每条数据都带来源与 as_of。</p>
      <div class="quick">
        <button class="primary" @click="emit('new-article')">＋ 新建投研文章</button>
        <button class="ghost" @click="emit('quick-command', '/quote')">查一只票 /quote</button>
        <button class="ghost" @click="emit('open-doc')">打开本地文本</button>
      </div>
      <div class="hint">
        输入 <code>/</code> 看全部命令 · <code>/dragon 002268</code> 龙虎榜 · <code>/report 600519</code> 研报
      </div>
      <div v-if="!props.hasToken" class="setup-cta">
        还没有配置模型：
        <button class="mini" data-action="settings-cta" @click="emit('open-settings')">选择使用方式</button>
      </div>
    </div>

    <div v-if="props.hiddenCount > 0" class="fold-note">
      已折叠更早的 {{ props.hiddenCount }} 条消息
      <button class="mini" data-action="unfold" @click="emit('unfold')">展开</button>
    </div>
    <div v-else-if="props.expanded && props.totalCount > props.foldLimit" class="fold-note">
      已展开全部 {{ props.totalCount }} 条
      <button class="mini" @click="emit('collapse')">收起</button>
    </div>

    <div v-for="m in props.messages" :key="m.id" class="msg" :class="m.role" :data-role="m.role">
      <div class="role">{{ m.role }}</div>

      <details v-if="m.role === 'reasoning'" class="reasoning">
        <summary>思考（{{ m.text.length }} 字）</summary>
        <pre class="reasoning-body">{{ m.text }}</pre>
      </details>

      <div v-else-if="m.role === 'assistant'" class="text md-body" v-html="props.mdHtml(m)"></div>

      <div v-else-if="m.role === 'proposal' && m.proposal" class="proposal-card history">
        <div class="proposal-head">
          <strong>改稿提议</strong>
          <span v-if="m.proposal.reason" class="proposal-reason">{{ m.proposal.reason }}</span>
        </div>
        <div v-for="(e, i) in m.proposal.edits" :key="i" class="proposal-edit">
          <div v-if="m.proposal.edits.length > 1" class="proposal-edit-index">第 {{ i + 1 }} 处</div>
          <div class="proposal-diff">
            <div class="proposal-side old"><span>原文</span><pre>{{ e.find }}</pre></div>
            <div class="proposal-side new"><span>改为</span><pre>{{ e.replace }}</pre></div>
          </div>
        </div>
        <div class="proposal-history-note">历史记录 · 不可再应用</div>
      </div>

      <div v-else-if="m.card" class="tool-card">
        <div class="tc-head">
          <span class="tc-title">{{ m.card.title }}</span>
          <span class="tc-badge" :class="m.card.status">{{ props.cardStatusLabel(m.card.status) }}</span>
          <span class="tc-asof">{{ m.card.asOf || '—' }}</span>
        </div>
        <details class="tc-detail">
          <summary>输入 / 输出</summary>
          <pre v-if="m.card.input" class="tc-pre">{{ m.card.input }}</pre>
          <pre v-if="m.card.output" class="tc-pre">{{ m.card.output }}</pre>
        </details>
        <div v-if="m.approvalId" class="tc-approval">
          <span v-if="!m.approvalDecision" class="tc-approval-wait">需要审批（{{ m.approvalRisk }}）</span>
          <div v-if="!m.approvalDecision" class="tc-approval-actions">
            <button class="mini" @click="props.decideApproval(m, 'reject')">拒绝</button>
            <button class="primary" @click="props.decideApproval(m, 'approve')">允许</button>
          </div>
          <span v-else class="tc-approval-done">
            {{ m.approvalDecision === 'approved' ? '已允许' : '已拒绝' }}
          </span>
        </div>
      </div>

      <div v-else class="text">{{ m.text }}</div>

      <div v-if="m.path" class="pathrow">
        <code class="filepath">{{ m.path }}</code>
        <button class="mini" @click="props.copyPath(m.path, `msg-${m.id}`)">
          {{ props.copiedKey === `msg-${m.id}` ? '已复制' : '复制' }}
        </button>
      </div>

      <div v-if="m.evidence" class="evidence-row">
        <div class="ev-head">
          <span class="ev-tag">证据 · {{ m.evidence.kind }}</span>
          <span class="ev-src">{{ m.evidence.source }}</span>
        </div>
        <div class="ev-sum">{{ m.evidence.summary }}</div>
        <div class="ev-meta">
          数据时间 {{ m.evidence.dataTime ?? '—' }} · as_of {{ m.evidence.asOf }}
        </div>
        <button class="mini" data-action="insert-evidence" @click="props.insertEvidence(m)">插入到文章</button>
      </div>

      <pre v-if="m.meta && !m.card" class="meta">{{ m.meta }}</pre>

      <button v-if="m.retryable" class="mini retry" data-action="retry" @click="props.retryLast()">重试</button>
    </div>
  </div>
</template>

<style scoped>
/* 对话 */
.messages {flex: 1;
  overflow: auto;
  padding: 14px 16px;}

.welcome {max-width: 460px;
  margin: 7vh auto 0;}

.welcome h1 {margin: 0 0 8px;
  font-size: 20px;
  font-weight: 700;}

.welcome p {margin: 0 0 16px;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--text-2);}

.welcome .quick {display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 16px;}

.welcome .hint {font-size: 11px;
  line-height: 1.9;
  color: #9ca3af;}

.welcome code {font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  background: #f3f4f6;
  border-radius: 4px;
  padding: 1px 5px;
  font-size: 10.5px;
  color: #374151;}

.msg {margin-bottom: 9px;
  font-size: 13px;
  line-height: 1.65;}

.msg .role {font-size: 10px;
  letter-spacing: 0.06em;
  color: #c4c9d1;
  text-transform: uppercase;
  margin-bottom: 2px;}

.msg .text {white-space: pre-wrap;
  word-break: break-word;}

.msg.user .text {background: #fff7ed;
  border-radius: 8px;
  padding: 7px 10px;}

.msg.system .text,
.msg.tool .text {color: #0b6b6a;
  font-size: 12px;}

.msg.error .text {color: #dc2626;
  font-size: 12px;}

.msg.reasoning .text {color: #9ca3af;
  font-size: 12px;
  font-style: italic;}

.pathrow {display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  margin-top: 6px;}

.filepath {font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  line-height: 1.5;
  color: #6b7280;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;}

.pathrow .filepath {background: #f9fafb;
  border: 1px solid rgba(0, 0, 0, 0.06);
  border-radius: 4px;
  padding: 2px 6px;
  white-space: normal;
  word-break: break-all;}

.evidence-row {display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
  margin-top: 6px;
  padding: 8px 10px;
  border-left: 3px solid var(--accent);
  background: #f6fbfb;
  border-radius: 4px;}

.ev-head {display: flex;
  align-items: baseline;
  gap: 8px;}

.ev-tag {font-size: 10.5px;
  color: #0b6b6a;}

.ev-src {font-size: 10.5px;
  color: #6b7280;}

.ev-sum {font-size: 11.5px;
  line-height: 1.55;
  color: #374151;}

.ev-meta {font-size: 10px;
  color: #9ca3af;}

.evidence-row .mini {align-self: flex-start;
  margin-top: 4px;}

/* 工具结果卡片（默认折叠） */
.tool-card {border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 8px;
  background: #fcfcfd;
  padding: 8px 10px;}

.tc-head {display: flex;
  align-items: center;
  gap: 8px;}

.tc-title {font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  color: #374151;}

.tc-badge {font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;}

.tc-badge.running {background: #fff7ed;
  color: #b45309;}

.tc-badge.ok {background: #f0fbfa;
  color: #0b6b6a;}

.tc-badge.fail {background: #fef3f2;
  color: #b42318;}

.tc-asof {margin-left: auto;
  font-size: 10px;
  color: #9ca3af;}

.tc-detail summary {margin-top: 6px;
  font-size: 10.5px;
  color: #9ca3af;
  cursor: pointer;}

.tc-pre {margin: 6px 0 0;
  padding: 8px;
  background: #fff;
  border: 1px solid rgba(0, 0, 0, 0.06);
  border-radius: 6px;
  font-size: 11px;
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;}

/* 思考（默认折叠） */
.reasoning summary {font-size: 11px;
  color: #9ca3af;
  cursor: pointer;}

.reasoning-body {margin: 6px 0 0;
  font-size: 11.5px;
  color: #9ca3af;
  font-style: italic;
  white-space: pre-wrap;
  max-height: 240px;
  overflow: auto;}

/* 折叠提示 */
.fold-note {display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 11px;
  color: #9ca3af;}

/* 没配模型时的入口 */
.setup-cta {margin-top: 14px;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  color: #b45309;}

.setup-cta .mini {height: 24px;
  border-color: rgba(249, 115, 22, 0.5);}

/* 工具卡内审批 */
.tc-approval {margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed rgba(180, 83, 9, 0.3);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;}

.tc-approval-wait {font-size: 11px;
  color: #b45309;}

.tc-approval-actions {display: flex;
  gap: 8px;}

.tc-approval-done {font-size: 11px;
  color: #6b7280;}

.proposal-card.history {margin: 6px 0;
  background: #fbfbfb;
  border-color: rgba(0, 0, 0, 0.08);}

.proposal-history-note {font-size: 10.5px;
  color: #9ca3af;
  text-align: right;}

/* 改稿提议 / 撤销条 */
.proposal-card {margin: 8px 14px 0;
  border: 1px solid rgba(249, 115, 22, 0.35);
  border-radius: 10px;
  background: #fffaf5;
  padding: 10px 12px;}

.proposal-head {display: flex;
  gap: 8px;
  align-items: baseline;
  font-size: 12.5px;}

.proposal-reason {color: #6b7280;
  font-size: 11.5px;}

.proposal-diff {display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin: 8px 0;}

.proposal-edit + .proposal-edit {margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed rgba(0, 0, 0, 0.08);}

.proposal-edit-index {font-size: 10.5px;
  color: #9ca3af;}

.proposal-side {border: 1px solid rgba(0, 0, 0, 0.06);
  border-radius: 8px;
  background: #fff;
  padding: 6px 8px;
  min-width: 0;}

.proposal-side > span {font-size: 10.5px;
  color: #9ca3af;}

.proposal-side pre {margin: 4px 0 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 11.5px;
  line-height: 1.6;
  max-height: 120px;
  overflow: auto;
  font-family: inherit;}

.proposal-side.new pre {color: #0f766e;}

.proposal-actions {display: flex;
  justify-content: flex-end;
  gap: 8px;}

button.primary {border: 1px solid var(--brand);
  background: var(--brand);
  color: #fff;}

button.primary:hover {background: #ea6a0c;}

button.ghost {border: 1px solid rgba(0, 0, 0, 0.12);
  background: #fff;
  color: #374151;}

button.ghost:hover {background: #f9fafb;}

.md-body p {margin: 0 0 8px;}

.md-body h1 {font-size: 17px;
  margin: 4px 0 8px;}

.md-body h2 {font-size: 15.5px;
  margin: 12px 0 6px;}

.md-body h3 {font-size: 14px;
  margin: 10px 0 4px;}

.md-body li {margin: 2px 0;}

.md-body blockquote {margin: 8px 0;
  padding: 4px 10px;
  border-left: 3px solid var(--accent);
  background: #f6fbfb;
  color: #374151;}

.md-body code {font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  background: #f3f4f6;
  padding: 1px 5px;
  border-radius: 4px;}

.md-body pre {margin: 8px 0;
  padding: 10px 12px;
  background: #0f172a;
  color: #e2e8f0;
  border-radius: 8px;
  overflow: auto;}

.md-body a {color: #0b6b6a;
  text-decoration: underline;}

.md-body table {width: 100%;
  border-collapse: collapse;
  margin: 8px 0;
  font-size: 12.5px;}

.md-body th {background: #f9fafb;
  font-weight: 600;}

.mini {flex-shrink: 0;
  height: 22px;
  padding: 0 7px;
  font-size: 10.5px;
  border-radius: 4px;
  border: 1px solid rgba(249, 115, 22, 0.35);
  background: #fff;
  color: var(--brand);
  cursor: pointer;
  white-space: nowrap;}

.mini:hover {background: #fff7ed;}
</style>
