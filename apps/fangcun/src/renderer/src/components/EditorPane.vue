<script setup lang="ts">
import { EditorContent, type Editor } from '@tiptap/vue-3';

/**
 * 产物区编辑器（从 App.vue 拆出，spec fangcun-shell FR-10）。
 *
 * 边界：只画「产物区头部 + 核查/恢复提示 + 编辑器 + 空态」。
 * TipTap 实例、自动保存、核查/文风/恢复的业务都还在 App —— 组件只收 props 发事件。
 */
export interface FactcheckView {
  summary: string;
}
export interface RecoveryView {
  mtime: number;
}

defineProps<{
  editor: Editor | null;
  rawMode: boolean;
  rawContent: string;
  rawReadonly: boolean;
  currentFilePath: string | null;
  currentDraftVersion: number | null;
  copiedKey: string;
  factcheckResult: FactcheckView | null;
  recoveryOffer: RecoveryView | null;
  styleProfile: unknown | null;
  timeLabel: (ms: number) => string;
}>();

const emit = defineEmits<{
  (e: 'update:rawContent', value: string): void;
  (e: 'schedule-raw-save'): void;
  (e: 'copy-path', path: string): void;
  (e: 'factcheck'): void;
  (e: 'style'): void;
  (e: 'style-off'): void;
  (e: 'insert-factcheck'): void;
  (e: 'close-factcheck'): void;
  (e: 'recover'): void;
  (e: 'discard-recovery'): void;
  (e: 'new-article'): void;
}>();
</script>

<template>
  <section class="workspace" data-action="editor-pane">
    <div class="pane-head">
      <span class="pane-title">产物区</span>
      <span v-if="currentDraftVersion" class="draft-tag">v{{ currentDraftVersion }}</span>
      <div v-if="currentFilePath" class="filebar">
        <code class="filepath">{{ currentFilePath }}</code>
        <button class="mini" @click="emit('copy-path', currentFilePath)">
          {{ copiedKey === 'pane' ? '已复制' : '复制路径' }}
        </button>
      </div>
      <span class="pane-actions">
        <button class="mini" data-action="factcheck" @click="emit('factcheck')">事实核查</button>
        <button class="mini" data-action="style" @click="emit('style')">文风画像</button>
        <button v-if="styleProfile" class="mini warn" data-action="style-off" @click="emit('style-off')">
          文风注入：开 ×
        </button>
      </span>
    </div>
    <div v-if="factcheckResult" class="factcheck-bar">
      <span class="fc-summary">{{ factcheckResult.summary }}</span>
      <button class="mini" data-action="insert-factcheck" @click="emit('insert-factcheck')">插入核查结果</button>
      <button class="mini" @click="emit('close-factcheck')">关闭</button>
    </div>
    <div v-if="recoveryOffer" class="recovery-bar">
      <span class="rb-text">发现未保存内容（{{ timeLabel(recoveryOffer.mtime) }}），比当前稿新</span>
      <button class="mini" data-action="recover" @click="emit('recover')">恢复</button>
      <button class="mini" @click="emit('discard-recovery')">忽略</button>
    </div>
    <div class="editor-wrap">
      <textarea
        v-if="rawMode"
        :value="rawContent"
        class="raw-editor"
        spellcheck="false"
        :readonly="rawReadonly"
        @input="emit('update:rawContent', ($event.target as HTMLTextAreaElement).value); emit('schedule-raw-save')"
      />
      <EditorContent v-else :editor="editor" class="editor" />
      <div v-if="!currentFilePath" class="pane-empty">
        <p class="pe-title">还没有打开产物</p>
        <p class="pe-hint">
          新建一篇文章，或从左侧列表选一篇。写下的内容会自动保存到 <code>04-article/draft-vN.md</code>。
        </p>
        <button class="primary" data-action="new-article-empty" @click="emit('new-article')">＋ 新建一篇文章</button>
      </div>
    </div>
  </section>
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
  padding: 5px 10px;
  font-size: 12px;
  cursor: pointer;
}
button.primary:hover { background: #ea6a0c; }
.workspace {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column
}
.workspace {
  background: #fff
}
.pane-head {
  flex: 0 0 40px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 14px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
  font-size: 11.5px;
  color: var(--text-2)
}
.pane-title {
  flex-shrink: 0;
  font-weight: 600;
  color: #374151
}
.draft-tag {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 4px;
  background: #f0fbfa;
  color: #0b6b6a;
  font-size: 10.5px
}
.filebar {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px
}
.pane-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0
}
.editor-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column
}
.pane-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 0 40px;
  text-align: center;
  background: #fff
}
.pane-empty .pe-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: #374151
}
.pane-empty .pe-hint {
  margin: 0 0 10px;
  max-width: 380px;
  font-size: 12px;
  line-height: 1.7;
  color: #9ca3af
}
.pane-empty code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  background: #f3f4f6;
  border-radius: 4px;
  padding: 1px 5px
}
.recovery-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  border-bottom: 1px solid rgba(249, 115, 22, 0.25);
  background: #fff7ed;
  font-size: 11.5px;
  color: #b45309
}
.recovery-bar .rb-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap
}
.factcheck-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
  background: #fafafa;
  font-size: 11px;
  color: #374151
}
.fc-summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap
}
.editor {
  flex: 1;
  overflow: auto;
  padding: 22px 28px
}
.raw-editor {
  flex: 1;
  width: 100%;
  min-height: 60vh;
  border: 0;
  outline: none;
  resize: none;
  padding: 28px 40px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
  line-height: 1.8;
  color: var(--text);
  background: #fff
}
.editor :deep(.ProseMirror) {
  max-width: 720px;
  margin: 0 auto;
  min-height: 100%;
  outline: none;
  font-size: 14.5px;
  line-height: 1.8
}
.editor :deep(.ProseMirror h1) {
  font-size: 22px;
  line-height: 1.4;
  margin: 0 0 12px
}
.editor :deep(.ProseMirror h2) {
  font-size: 16px;
  margin: 22px 0 8px
}
.editor :deep(.ProseMirror blockquote) {
  margin: 10px 0;
  padding: 6px 12px;
  border-left: 3px solid var(--accent);
  background: #f6fbfb;
  color: #374151
}
.editor :deep(.ProseMirror p) {
  margin: 0 0 10px
}
.editor :deep(.ProseMirror .is-editor-empty:first-child::before) {
  content: attr(data-placeholder);
  color: #c4c9d1;
  float: left;
  height: 0;
  pointer-events: none
}
</style>
