<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { EditorContent, type Editor } from '@tiptap/vue-3';

/**
 * 写作模式（spec fangcun-writing-mode）—— M1b-1 只做三栏骨架。
 *
 * 口径：
 *   - 左：本空间目录（新建 / 打开；外部文档由 App 侧判只读，本组件不判权限）；
 *   - 中：编辑器（复用 App 里那份 TipTap 实例，本组件只负责摆位置）+ 底部 AI 输入；
 *   - 右：改动刻度（M1b-2 才做定位与逐处接受，这里先给数量与占位，不假装能点）。
 * 不做：diff 定位、逐处接受、版本（M1b-2 / M1b-3）。
 */
interface TreeNodeLike {
  name: string;
  path: string;
  type: 'dir' | 'file';
  children?: TreeNodeLike[];
}

const props = defineProps<{
  editor: Editor | null;
  nodes: TreeNodeLike[];
  spaceName?: string;
  docTitle?: string;
  savedAt?: string | null;
  autosaveError?: string | null;
  busy: boolean;
  proposalCount: number;
  versionLabel?: string;
}>();

const emit = defineEmits<{
  (e: 'send', text: string): void;
  (e: 'save'): void;
  (e: 'newDoc'): void;
  (e: 'openFile', path: string): void;
  (e: 'exit'): void;
}>();

const text = ref('');
const expanded = ref<Set<string>>(new Set());

watch(
  () => props.nodes,
  (nodes) => {
    const next = new Set(expanded.value);
    for (const n of nodes) if (n.type === 'dir') next.add(n.path);
    expanded.value = next;
  },
  { immediate: true },
);

const fileCount = computed(() => {
  let n = 0;
  const walk = (nodes: TreeNodeLike[]): void => {
    for (const node of nodes) {
      if (node.type === 'file') n += 1;
      else if (node.children) walk(node.children);
    }
  };
  walk(props.nodes);
  return n;
});

const rows = computed<Array<{ node: TreeNodeLike; depth: number }>>(() => {
  const out: Array<{ node: TreeNodeLike; depth: number }> = [];
  const walk = (nodes: TreeNodeLike[], depth: number): void => {
    for (const node of nodes) {
      out.push({ node, depth });
      if (node.type === 'dir' && expanded.value.has(node.path) && node.children?.length) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(props.nodes, 0);
  return out;
});

function toggleDir(p: string): void {
  const next = new Set(expanded.value);
  if (next.has(p)) next.delete(p);
  else next.add(p);
  expanded.value = next;
}

function onRow(node: TreeNodeLike): void {
  if (node.type === 'dir') toggleDir(node.path);
  else emit('openFile', node.path);
}

function submit(): void {
  const t = text.value.trim();
  if (t.length === 0 || props.busy) return;
  text.value = '';
  emit('send', t);
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
}
</script>

<template>
  <section class="writing" data-view="writing">
    <!-- 左：本空间目录 -->
    <aside class="wm-tree">
      <header class="wm-tree-head">
        <span class="wm-tree-title">{{ spaceName ?? '方寸空间' }}</span>
        <span class="wm-tree-count">{{ fileCount }}</span>
      </header>
      <div class="wm-tree-body">
        <button
          v-for="row in rows"
          :key="row.node.path"
          class="wm-row"
          :class="{ dir: row.node.type === 'dir' }"
          :style="{ paddingLeft: `${8 + row.depth * 12}px` }"
          :title="row.node.path"
          data-action="wm-row"
          :data-path="row.node.path"
          @click="onRow(row.node)"
        >
          <span class="wm-caret">{{
            row.node.type === 'dir' ? (expanded.has(row.node.path) ? '▾' : '▸') : '·'
          }}</span>
          <span class="wm-name">{{ row.node.name }}</span>
        </button>
        <p v-if="rows.length === 0" class="wm-empty">空间里还没有文件</p>
      </div>
      <footer class="wm-tree-foot">
        <button class="wm-btn" data-action="wm-new" @click="emit('newDoc')">新建文章</button>
      </footer>
    </aside>

    <!-- 中：编辑器 + 底部 AI -->
    <div class="wm-main">
      <header class="wm-docbar">
        <strong class="wm-doc-title">{{ docTitle || '未打开文稿' }}</strong>
        <span v-if="autosaveError" class="wm-save bad">自动保存失败</span>
        <span v-else-if="savedAt" class="wm-save ok">已保存 {{ savedAt }}</span>
        <span v-if="versionLabel" class="wm-version">{{ versionLabel }}</span>
        <div class="wm-docbar-actions">
          <button class="wm-btn" data-action="wm-save" @click="emit('save')">保存</button>
          <button class="wm-btn ghost" data-action="wm-exit" @click="emit('exit')">返回首页</button>
        </div>
      </header>
      <div class="wm-editor">
        <EditorContent :editor="editor" />
      </div>
      <div class="wm-composer">
        <textarea
          v-model="text"
          class="wm-input"
          data-action="wm-input"
          rows="1"
          :placeholder="busy ? 'AI 正在处理…' : '让 AI 改这段：Enter 发送 / Shift+Enter 换行'"
          :disabled="busy"
          @keydown="onKeydown"
        />
        <button class="wm-send" data-action="wm-send" :disabled="busy || text.trim().length === 0" @click="submit">
          发送
        </button>
      </div>
    </div>

    <!-- 右：改动刻度（M1b-2 才可点） -->
    <aside class="wm-gutter" data-action="wm-gutter">
      <div class="wm-gutter-head">
        <span class="wm-gutter-count" :class="{ zero: proposalCount === 0 }">{{ proposalCount }}</span>
        <span class="wm-gutter-label">处改动</span>
      </div>
      <div class="wm-gutter-track">
        <div v-for="i in Math.min(proposalCount, 40)" :key="i" class="wm-marker" />
      </div>
      <p class="wm-gutter-hint">{{ proposalCount === 0 ? '暂无改动' : '逐处对比在 M1b-2' }}</p>
    </aside>
  </section>
</template>

<style scoped>
.writing {
  flex: 1;
  min-height: 0;
  display: flex;
  background: #fff;
}
.wm-tree {
  width: 240px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  background: #fcfcfd;
}
.wm-tree-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--line, rgba(0, 0, 0, 0.08));
}
.wm-tree-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text, #1a1a1f);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wm-tree-count {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-2, #6b7280);
}
.wm-tree-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 6px 0;
}
.wm-row {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  border: 0;
  background: transparent;
  padding: 4px 8px;
  font-size: 12.5px;
  text-align: left;
  color: var(--text, #1a1a1f);
  cursor: pointer;
}
.wm-row:hover {
  background: rgba(249, 115, 22, 0.06);
}
.wm-row.dir {
  font-weight: 600;
}
.wm-caret {
  width: 12px;
  color: var(--text-2, #6b7280);
}
.wm-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wm-empty {
  padding: 10px 12px;
  font-size: 12px;
  color: var(--text-2, #6b7280);
}
.wm-tree-foot {
  padding: 8px 10px;
  border-top: 1px solid var(--line, rgba(0, 0, 0, 0.08));
}
.wm-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.wm-docbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--line, rgba(0, 0, 0, 0.08));
}
.wm-doc-title {
  font-size: 13px;
  color: var(--text, #1a1a1f);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wm-save {
  font-size: 11px;
}
.wm-save.ok {
  color: var(--accent, #0ea5a4);
}
.wm-save.bad {
  color: #b91c1c;
}
.wm-version {
  font-size: 11px;
  color: var(--text-2, #6b7280);
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  border-radius: 999px;
  padding: 1px 7px;
}
.wm-docbar-actions {
  margin-left: auto;
  display: flex;
  gap: 6px;
}
.wm-btn {
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  background: #fff;
  border-radius: 7px;
  padding: 5px 10px;
  font-size: 12px;
  color: var(--text, #1a1a1f);
  cursor: pointer;
}
.wm-btn.ghost:hover {
  border-color: rgba(249, 115, 22, 0.4);
  color: var(--brand, #f97316);
}
.wm-editor {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.wm-editor :deep(.ProseMirror) {
  min-height: 100%;
  padding: 22px 26px 40px;
  font-size: 14px;
  line-height: 1.75;
  color: var(--text, #1a1a1f);
  outline: none;
}
.wm-editor :deep(.ProseMirror h1) {
  font-size: 22px;
}
.wm-editor :deep(.ProseMirror h2) {
  font-size: 18px;
}
.wm-editor :deep(.ProseMirror table) {
  border-collapse: collapse;
}
.wm-editor :deep(.ProseMirror td),
.wm-editor :deep(.ProseMirror th) {
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  padding: 5px 8px;
}
.wm-composer {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 10px 14px;
  border-top: 1px solid var(--line, rgba(0, 0, 0, 0.08));
}
.wm-input {
  flex: 1;
  resize: none;
  max-height: 120px;
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  border-radius: 9px;
  padding: 8px 10px;
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
}
.wm-input:focus {
  border-color: rgba(249, 115, 22, 0.5);
}
.wm-send {
  border: 0;
  background: var(--brand, #f97316);
  color: #fff;
  border-radius: 8px;
  padding: 8px 14px;
  font-size: 12.5px;
  cursor: pointer;
}
.wm-send:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.wm-gutter {
  width: 84px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 10px 6px;
  border-left: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  background: #fcfcfd;
}
.wm-gutter-head {
  display: flex;
  align-items: baseline;
  gap: 3px;
}
.wm-gutter-count {
  font-size: 16px;
  font-weight: 650;
  color: var(--brand, #f97316);
}
.wm-gutter-count.zero {
  color: #c4c9d1;
}
.wm-gutter-label {
  font-size: 10.5px;
  color: var(--text-2, #6b7280);
}
.wm-gutter-track {
  flex: 1;
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: center;
  padding-top: 6px;
  overflow: hidden;
}
.wm-marker {
  width: 34px;
  height: 4px;
  border-radius: 2px;
  background: rgba(249, 115, 22, 0.55);
}
.wm-gutter-hint {
  margin: 0;
  font-size: 10px;
  text-align: center;
  color: #9aa3af;
  line-height: 1.4;
}
</style>
