<script setup lang="ts">
import { nextTick, ref } from 'vue';

/**
 * 对话输入区（从 App.vue 拆出，spec fangcun-shell FR-10）。
 *
 * 含：选区条 / 改稿提议卡 / 撤销条 / 命令面板 / 快捷命令 / 输入框。
 * 边界：所有状态与动作仍在 App（palette 过滤、发送、应用提议都是父组件的逻辑），
 * 组件只负责画 + 把事件原样抛回去；`focus()` 由父组件通过 ref 调用。
 */
export interface ProposalEditLike {
  find: string;
  replace: string;
}
export interface ProposalLike {
  reason?: string;
  edits: ProposalEditLike[];
  docPath?: string | null;
  docName?: string | null;
}
export interface CommandLike {
  cmd: string;
  title: string;
  hint: string;
}
export interface ToolLike {
  name: string;
  title: string;
  risk: string;
}

const props = defineProps<{
  busy: boolean;
  editPending: boolean;
  rawMode: boolean;
  selectionLength: number;
  proposal: ProposalLike | null;
  proposalBusy: boolean;
  lastAppliedPath: string | null;
  instruction: string;
  paletteVisible: boolean;
  commands: CommandLike[];
  paletteIndex: number;
  tools: ToolLike[];
  quickCommands: string[];
}>();

const emit = defineEmits<{
  (e: 'update:instruction', v: string): void;
  (e: 'bold-selection'): void;
  (e: 'rewrite-selection'): void;
  (e: 'clear-selection'): void;
  (e: 'dismiss-proposal'): void;
  (e: 'apply-proposal'): void;
  (e: 'undo-apply'): void;
  (e: 'accept-command', item: CommandLike): void;
  (e: 'quick-command', cmd: string): void;
  (e: 'send'): void;
  (e: 'composer-keydown', ev: KeyboardEvent): void;
}>();

const textareaEl = ref<HTMLTextAreaElement | null>(null);

async function focus(): Promise<void> {
  await nextTick();
  textareaEl.value?.focus();
}

defineExpose({ focus });

function onInput(ev: Event): void {
  emit('update:instruction', (ev.target as HTMLTextAreaElement).value);
}
</script>

<template>
  <div v-if="!props.rawMode && props.selectionLength > 0" class="selection-bar" data-testid="selection-bar">
    <span>已选中 {{ props.selectionLength }} 字</span>
    <button class="mini" data-action="bold-selection" @click="emit('bold-selection')">加粗</button>
    <button class="mini" data-action="rewrite-selection" @click="emit('rewrite-selection')">改写选中</button>
    <button class="mini" @click="emit('clear-selection')">取消</button>
  </div>

  <div v-if="props.busy && props.editPending" class="progress-hint">正在生成改稿提议…（可能需要 1–2 分钟）</div>

  <div v-if="props.proposal" class="proposal-card" data-testid="artifact-proposal">
    <div class="proposal-head">
      <strong>建议修改</strong>
      <span v-if="props.proposal.reason" class="proposal-reason">{{ props.proposal.reason }}</span>
    </div>
    <div v-for="(e, i) in props.proposal.edits" :key="i" class="proposal-edit">
      <div v-if="props.proposal.edits.length > 1" class="proposal-edit-index">第 {{ i + 1 }} 处</div>
      <div class="proposal-diff">
        <div class="proposal-side old"><span>原文</span><pre>{{ e.find }}</pre></div>
        <div class="proposal-side new"><span>改为</span><pre>{{ e.replace }}</pre></div>
      </div>
    </div>
    <div class="proposal-actions">
      <button class="ghost" @click="emit('dismiss-proposal')">放弃</button>
      <button class="primary" :disabled="props.proposalBusy || !props.proposal.docPath" @click="emit('apply-proposal')">
        {{
          props.proposalBusy
            ? '应用中…'
            : !props.proposal.docPath
              ? '只读预览不可应用'
              : props.proposal.edits.length > 1
                ? `应用 ${props.proposal.edits.length} 处修改`
                : '应用到文章'
        }}
      </button>
    </div>
  </div>

  <div v-if="props.lastAppliedPath" class="undo-bar">
    已应用修改
    <button class="mini" @click="emit('undo-apply')">撤销</button>
  </div>

  <div class="composer" :data-busy="props.busy ? '1' : '0'">
    <div v-if="props.paletteVisible" class="palette">
      <div class="palette-group">命令</div>
      <button
        v-for="(c, i) in props.commands"
        :key="c.cmd"
        class="palette-item"
        :class="{ active: i === props.paletteIndex }"
        @mousedown.prevent="emit('accept-command', c)"
      >
        <code class="p-cmd">{{ c.cmd }}</code>
        <span class="p-title">{{ c.title }}</span>
        <span class="p-hint">{{ c.hint }}</span>
      </button>
      <template v-if="props.tools.length > 0">
        <div class="palette-group">已注册工具（模型可调）</div>
        <div v-for="t in props.tools" :key="t.name" class="palette-tool">
          <code class="p-cmd">{{ t.name }}</code>
          <span class="p-hint">{{ t.title }} · risk={{ t.risk }}</span>
        </div>
      </template>
      <div class="palette-foot">↑↓ 选择 · Enter/空格 采纳（/read 会直接弹文件选择）· Esc 清空</div>
    </div>
    <div class="chips">
      <button v-for="c in props.quickCommands" :key="c" class="chip" @click="emit('quick-command', c)">{{ c }}</button>
    </div>
    <div class="composer-row">
      <textarea
        ref="textareaEl"
        :value="props.instruction"
        rows="2"
        placeholder="直接提问，或打 / 选命令、点上方快捷命令"
        @input="onInput"
        @keydown="emit('composer-keydown', $event)"
      />
      <button class="primary" :disabled="props.busy" @click="emit('send')">{{ props.busy ? '生成中…' : '发送' }}</button>
    </div>
  </div>
</template>

<style scoped>
.mini {
  flex-shrink: 0;
  height: 22px;
  padding: 0 7px;
  font-size: 10.5px;
  border-radius: 4px;
  border: 1px solid rgba(249, 115, 22, 0.35);
  background: #fff;
  color: var(--brand);
  cursor: pointer;
  white-space: nowrap;
}
.mini:hover { background: #fff7ed; }
button.primary {
  border: 1px solid var(--brand);
  background: var(--brand);
  color: #fff;
  border-radius: 6px;
  padding: 5px 12px;
  font-size: 12.5px;
  cursor: pointer;
}
button.primary:hover { background: #ea6a0c; }
button.primary:disabled { opacity: 0.5; cursor: not-allowed; }
button.ghost {
  border: 1px solid rgba(0, 0, 0, 0.12);
  background: #fff;
  color: #374151;
  border-radius: 6px;
  padding: 5px 12px;
  font-size: 12.5px;
  cursor: pointer;
}
button.ghost:hover { background: #f9fafb; }
.proposal-card.history {margin: 6px 0;
  background: #fbfbfb;
  border-color: rgba(0, 0, 0, 0.08);}
.proposal-history-note {font-size: 10.5px;
  color: #9ca3af;
  text-align: right;}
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
.selection-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 8px 14px 0;
  padding: 6px 8px;
  border: 1px solid rgba(249, 115, 22, 0.3);
  border-radius: 8px;
  background: #fffaf5;
  font-size: 11.5px;
  color: #6b7280
}
.composer {
  position: relative;
  padding: 8px 12px 10px;
  border-top: 1px solid var(--line);
  background: #fff
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-bottom: 6px
}
.chip {
  flex-shrink: 0;
  height: 22px;
  padding: 0 8px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  color: var(--text-2);
  background: #f9fafb;
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 999px;
  cursor: pointer
}
.chip:hover {
  color: var(--brand);
  border-color: rgba(249, 115, 22, 0.4);
  background: #fff7ed
}
.composer-row {
  display: flex;
  align-items: flex-end;
  gap: 8px
}
.composer-row textarea {
  flex: 1;
  min-height: 56px;
  max-height: 180px;
  resize: none;
  padding: 8px 10px;
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 8px;
  outline: none
}
.composer-row textarea:focus {
  border-color: var(--brand);
  box-shadow: 0 0 0 3px rgba(249, 115, 22, 0.08)
}
.composer-row button {
  height: 34px;
  padding: 0 14px
}
.palette {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 100%;
  margin-bottom: 6px;
  background: #fff;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.1);
  padding: 6px;
  max-height: 280px;
  overflow: auto;
  z-index: 10
}
.palette-group {
  padding: 4px 8px;
  font-size: 10px;
  letter-spacing: 0.04em;
  color: #9ca3af;
  text-transform: uppercase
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
  color: var(--text);
  cursor: pointer
}
.palette-item.active {
  background: #fff7ed
}
.palette-item:hover {
  background: #fff7ed
}
.palette-tool {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 4px 8px;
  font-size: 12px;
  color: var(--text-2)
}
.p-cmd {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  color: var(--brand);
  flex-shrink: 0
}
.p-title {
  font-size: 12px;
  flex-shrink: 0
}
.p-hint {
  font-size: 11px;
  color: #9ca3af;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap
}
.palette-foot {
  padding: 6px 8px 2px;
  font-size: 10px;
  color: #d1d5db;
  border-top: 1px solid rgba(0, 0, 0, 0.05);
  margin-top: 4px
}
.progress-hint {
  margin: 8px 14px 0;
  font-size: 11.5px;
  color: #b45309
}
.undo-bar {
  margin: 6px 14px 0;
  font-size: 11.5px;
  color: #6b7280;
  display: flex;
  align-items: center;
  gap: 8px
}
</style>
