<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { renderMarkdown } from '@fangcun/core';

/**
 * 空间浏览浮层（spec fangcun-space-browser）。
 *
 * 口径：
 *   - 目录树从工作台左栏搬到这里，`v-if` 全屏覆盖，Esc / 点遮罩关闭；
 *   - 外部索引文档默认**只读**（不在空间根内 → 锁 + 「修改授权」入口）；
 *   - 预览是只读的，真要改点「用编辑器打开」回到写作/工作台（本次不在这里直接编辑，NG1）。
 * 不做：AI 改稿、批量操作、上传、版本（各归其位）。
 */
interface TreeNodeLike {
  name: string;
  path: string;
  type: 'dir' | 'file';
  children?: TreeNodeLike[];
}

const props = defineProps<{
  nodes: TreeNodeLike[];
  spaceRoot?: string;
  spaceName?: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'open', path: string): void;
  (e: 'grant', path: string): void;
}>();

interface Row {
  node: TreeNodeLike;
  depth: number;
}

/** 默认展开第一层目录，其余折叠（大空间也不会一次铺满） */
const expanded = ref<Set<string>>(new Set());
const query = ref('');
const mode = ref<'name' | 'content'>('name');
const selected = ref<string | null>(null);
const content = ref('');
const loadError = ref<string | null>(null);
const loading = ref(false);
/** 是否可编辑（主进程 grant:check 的结论；null = 未查） */
const canEdit = ref<boolean | null>(null);
const grantPanel = ref(false);
const grantLevel = ref<'edit' | 'ai-write'>('edit');
const grantScope = ref<'file' | 'dir' | 'space'>('file');
const grantDuration = ref<'session' | 'today' | 'always'>('today');
const grantMsg = ref<string | null>(null);
const grantBusy = ref(false);
const searchEl = ref<HTMLInputElement | null>(null);

const TEXT_EXTS = new Set(['md', 'markdown', 'txt', 'csv', 'tsv', 'json', 'jsonl', 'log', 'yml', 'yaml', 'html', 'ts', 'js', 'py', 'sh', 'xml', 'sql', 'vue']);

function extOf(p: string): string {
  const i = p.lastIndexOf('.');
  return i < 0 ? '' : p.slice(i + 1).toLowerCase();
}

/** 展开状态：顶层目录默认展开 */
watch(
  () => props.nodes,
  (nodes) => {
    const next = new Set(expanded.value);
    for (const n of nodes) if (n.type === 'dir') next.add(n.path);
    expanded.value = next;
  },
  { immediate: true },
);

const rows = computed<Row[]>(() => {
  if (query.value.trim().length > 0) return [];
  const out: Row[] = [];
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

/** 按名字过滤：递归全树（不受折叠影响），最多 50 条 */
const nameHits = computed<Row[]>(() => {
  const q = query.value.trim().toLowerCase();
  if (q.length === 0) return [];
  const out: Row[] = [];
  const walk = (nodes: TreeNodeLike[], depth: number): void => {
    for (const node of nodes) {
      if (node.name.toLowerCase().includes(q)) out.push({ node, depth });
      if (out.length >= 50) return;
      if (node.children?.length) walk(node.children, depth + 1);
      if (out.length >= 50) return;
    }
  };
  walk(props.nodes, 0);
  return out;
});

function inSpace(pathValue: string): boolean {
  if (!props.spaceRoot) return false;
  return pathValue === props.spaceRoot || pathValue.startsWith(`${props.spaceRoot}/`);
}

const selectedReadonly = computed(() => (selected.value ? canEdit.value !== true : true));
const isMarkdown = computed(() => selected.value !== null && ['md', 'markdown'].includes(extOf(selected.value)));
const isText = computed(() => selected.value !== null && TEXT_EXTS.has(extOf(selected.value)));
const rendered = computed(() => (isMarkdown.value ? renderMarkdown(content.value) : ''));
const spaceFileCount = computed(() => {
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

function toggleDir(pathValue: string): void {
  const next = new Set(expanded.value);
  if (next.has(pathValue)) next.delete(pathValue);
  else next.add(pathValue);
  expanded.value = next;
}

async function refreshGrant(pathValue: string): Promise<void> {
  try {
    const res = await window.desktopAPI.grant.check({ path: pathValue, level: 'edit' });
    canEdit.value = Boolean(res.ok && res.allowed);
  } catch {
    canEdit.value = false;
  }
}

async function preview(pathValue: string): Promise<void> {
  selected.value = pathValue;
  content.value = '';
  loadError.value = null;
  grantPanel.value = false;
  grantMsg.value = null;
  void refreshGrant(pathValue);
  if (!isText.value) return;
  loading.value = true;
  try {
    const res = await window.desktopAPI.doc.openPath({ path: pathValue });
    if (!res.ok) {
      loadError.value = res.error ?? '读取失败';
      return;
    }
    content.value = String(res.content ?? '');
  } finally {
    loading.value = false;
  }
}

function onRowClick(node: TreeNodeLike): void {
  if (node.type === 'dir') toggleDir(node.path);
  else void preview(node.path);
}

async function saveGrant(): Promise<void> {
  if (!selected.value || grantBusy.value) return;
  grantBusy.value = true;
  grantMsg.value = null;
  try {
    const res = await window.desktopAPI.grant.save({
      path: selected.value,
      level: grantLevel.value,
      scope: grantScope.value,
      duration: grantDuration.value,
    });
    if (!res.ok) {
      grantMsg.value = res.error ?? '授权失败';
      return;
    }
    grantPanel.value = false;
    grantMsg.value = '已授权（可撤销；每次写入会进审计）';
    await refreshGrant(selected.value);
  } catch (err) {
    grantMsg.value = (err as Error).message;
  } finally {
    grantBusy.value = false;
  }
}

function close(): void {
  emit('close');
}

function onWindowKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault();
    close();
  }
}

onMounted(() => {
  window.addEventListener('keydown', onWindowKeydown);
  requestAnimationFrame(() => searchEl.value?.focus());
});
onBeforeUnmount(() => window.removeEventListener('keydown', onWindowKeydown));
</script>

<template>
  <div class="space-browser" data-action="space-browser" @click.self="close">
    <div class="sb-panel" role="dialog" aria-label="空间浏览">
      <header class="sb-head">
        <div class="sb-title">
          <strong>{{ spaceName ?? '方寸空间' }}</strong>
          <span class="sb-sub">{{ spaceFileCount }} 个文件 · 只读预览</span>
        </div>
        <input
          ref="searchEl"
          v-model="query"
          class="sb-search"
          data-action="space-search"
          type="search"
          placeholder="按文件名找（⌘⇧O 打开 / Esc 关闭）"
          @keydown.esc.stop="close"
        />
        <button class="sb-icon" data-action="space-close" title="关闭" @click="close">✕</button>
      </header>

      <div class="sb-body">
        <aside class="sb-tree">
          <button
            v-for="row in query.trim() ? nameHits : rows"
            :key="row.node.path"
            class="sb-row"
            :class="{ dir: row.node.type === 'dir', active: row.node.path === selected }"
            :style="{ paddingLeft: `${10 + row.depth * 13}px` }"
            :title="row.node.path"
            data-action="space-row"
            :data-path="row.node.path"
            @click="onRowClick(row.node)"
          >
            <span class="sb-caret">{{
              row.node.type === 'dir' ? (expanded.has(row.node.path) ? '▾' : '▸') : '·'
            }}</span>
            <span class="sb-name">{{ row.node.name }}</span>
          </button>
          <p v-if="(query.trim() ? nameHits : rows).length === 0" class="sb-empty">
            {{ query.trim() ? '没有匹配的文件名' : '空间里还没有文件' }}
          </p>
        </aside>

        <section class="sb-preview">
          <template v-if="!selected">
            <div class="sb-placeholder">
              <p>从左边选一个文件预览。</p>
              <p class="sb-hint">要改文件，先「用编辑器打开」；外部文档需要「修改授权」。</p>
            </div>
          </template>
          <template v-else>
            <header class="sb-file-head">
              <div class="sb-file-info">
                <strong class="sb-file-name">{{ selected.split('/').pop() }}</strong>
                <span class="sb-file-path">{{ selected }}</span>
              </div>
              <div class="sb-file-actions">
                <span v-if="selectedReadonly" class="sb-lock" data-action="space-lock">只读 · 未授权</span>
                <span v-else class="sb-ok" data-action="space-editable">可编辑</span>
                <button
                  v-if="selectedReadonly"
                  class="sb-btn"
                  data-action="space-grant"
                  @click="grantPanel = !grantPanel"
                >
                  修改授权
                </button>
                <button class="sb-btn primary" data-action="space-open-file" @click="emit('open', selected)">
                  用编辑器打开
                </button>
              </div>
            </header>
            <div v-if="grantPanel" class="sb-grant" data-action="space-grant-panel">
              <label>级别
                <select v-model="grantLevel" data-action="grant-level">
                  <option value="edit">手动编辑</option>
                  <option value="ai-write">允许 AI 改</option>
                </select>
              </label>
              <label>范围
                <select v-model="grantScope" data-action="grant-scope">
                  <option value="file">这个文件</option>
                  <option value="dir">所在目录</option>
                  <option value="space">整个空间</option>
                </select>
              </label>
              <label>时长
                <select v-model="grantDuration" data-action="grant-duration">
                  <option value="session">本次运行</option>
                  <option value="today">今天</option>
                  <option value="always">始终</option>
                </select>
              </label>
              <button class="sb-btn primary" data-action="grant-save" :disabled="grantBusy" @click="saveGrant">
                {{ grantBusy ? '保存中…' : '授权' }}
              </button>
              <button class="sb-btn" data-action="grant-cancel" @click="grantPanel = false">取消</button>
            </div>
            <p v-if="grantMsg" class="sb-grant-msg" data-action="grant-msg">{{ grantMsg }}</p>
            <div class="sb-content">
              <p v-if="loadError" class="sb-error">{{ loadError }}</p>
              <p v-else-if="loading" class="sb-hint">读取中…</p>
              <p v-else-if="!isText" class="sb-hint">无法预览：非文本 / 办公文件（{{ extOf(selected) || '未知类型' }}）</p>
              <div v-else-if="isMarkdown" class="sb-markdown" v-html="rendered" />
              <pre v-else class="sb-pre">{{ content }}</pre>
            </div>
          </template>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.space-browser {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: rgba(17, 24, 39, 0.32);
  display: flex;
  align-items: stretch;
  justify-content: center;
  padding: 40px 48px;
}
.sb-panel {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: #fff;
  border-radius: 14px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.22);
  overflow: hidden;
}
.sb-head {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--line, rgba(0, 0, 0, 0.08));
}
.sb-title {
  display: flex;
  flex-direction: column;
  min-width: 150px;
}
.sb-title strong {
  font-size: 14px;
  color: var(--text, #1a1a1f);
}
.sb-sub {
  font-size: 11px;
  color: var(--text-2, #6b7280);
}
.sb-search {
  flex: 1;
  min-width: 0;
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  border-radius: 8px;
  padding: 7px 10px;
  font-size: 12.5px;
  outline: none;
}
.sb-search:focus {
  border-color: rgba(249, 115, 22, 0.5);
}
.sb-icon {
  border: 0;
  background: transparent;
  font-size: 14px;
  color: var(--text-2, #6b7280);
  cursor: pointer;
  padding: 4px 6px;
}
.sb-body {
  flex: 1;
  min-height: 0;
  display: flex;
}
.sb-tree {
  width: 280px;
  border-right: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  overflow: auto;
  padding: 8px 0;
  background: #fcfcfd;
}
.sb-row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  border: 0;
  background: transparent;
  padding: 5px 10px;
  font-size: 12.5px;
  text-align: left;
  color: var(--text, #1a1a1f);
  cursor: pointer;
}
.sb-row:hover {
  background: rgba(249, 115, 22, 0.06);
}
.sb-row.active {
  background: rgba(14, 165, 164, 0.1);
  color: var(--accent, #0ea5a4);
}
.sb-row.dir {
  font-weight: 600;
}
.sb-caret {
  width: 12px;
  color: var(--text-2, #6b7280);
}
.sb-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb-empty {
  padding: 10px 14px;
  font-size: 12px;
  color: var(--text-2, #6b7280);
}
.sb-preview {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.sb-placeholder {
  margin: auto;
  text-align: center;
  color: var(--text-2, #6b7280);
  font-size: 13px;
}
.sb-hint {
  font-size: 11.5px;
  color: #9aa3af;
}
.sb-file-head {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--line, rgba(0, 0, 0, 0.08));
}
.sb-file-info {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
}
.sb-file-name {
  font-size: 13px;
  color: var(--text, #1a1a1f);
}
.sb-file-path {
  font-size: 10.5px;
  color: #9aa3af;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb-file-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.sb-lock {
  font-size: 11px;
  color: #b45309;
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: 999px;
  padding: 2px 8px;
}
.sb-ok {
  font-size: 11px;
  color: var(--accent, #0ea5a4);
}
.sb-btn {
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  background: #fff;
  border-radius: 7px;
  padding: 5px 10px;
  font-size: 12px;
  cursor: pointer;
}
.sb-btn.primary {
  border-color: var(--brand, #f97316);
  color: var(--brand, #f97316);
}
.sb-grant {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  background: #fffdf7;
  font-size: 11.5px;
  color: var(--text-2, #6b7280);
  flex-wrap: wrap;
}
.sb-grant select {
  margin-left: 4px;
  border: 1px solid var(--line, rgba(0, 0, 0, 0.1));
  border-radius: 6px;
  padding: 3px 6px;
  font-size: 11.5px;
}
.sb-grant-msg {
  margin: 0;
  padding: 6px 16px;
  font-size: 11.5px;
  color: #b45309;
  background: #fffbeb;
}
.sb-content {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 16px 20px;
}
.sb-markdown {
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--text, #1a1a1f);
}
.sb-markdown :deep(h1) {
  font-size: 20px;
}
.sb-markdown :deep(h2) {
  font-size: 17px;
}
.sb-markdown :deep(table) {
  border-collapse: collapse;
}
.sb-markdown :deep(td),
.sb-markdown :deep(th) {
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  padding: 4px 8px;
}
.sb-pre {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  color: #374151;
}
.sb-error {
  color: #b91c1c;
  font-size: 12.5px;
}
</style>
