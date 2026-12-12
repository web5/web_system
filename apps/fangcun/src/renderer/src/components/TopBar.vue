<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';

/**
 * 顶栏（从 App.vue 拆出，spec fangcun-shell FR-10 / G4 顶栏收口）。
 * 标题就地编辑的输入框聚焦在组件内（watch editingTitle），父组件只切编辑态。
 */
export interface DraftOptionLike {
  path: string;
  version: number;
}

const props = defineProps<{
  view: 'home' | 'workspace' | 'writing';
  bundleName: string | null;
  hasBundle: boolean;
  editingTitle: boolean;
  titleDraft: string;
  autosaveError: string | null;
  autosaveAt: string | null;
  drafts: DraftOptionLike[];
  currentFilePath: string | null;
  currentDraftVersion: number | null;
  busy: boolean;
  loggedIn: boolean;
  accountName: string;
  memoryPending: number;
  bundleCount: number;
  productsOpen: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:titleDraft', v: string): void;
  (e: 'brand-home'): void;
  (e: 'view-home'): void;
  (e: 'view-workspace'): void;
  (e: 'start-edit-title'): void;
  (e: 'commit-title'): void;
  (e: 'cancel-title'): void;
  (e: 'new-article'): void;
  (e: 'switch-draft', path: string): void;
  (e: 'new-draft'): void;
  (e: 'open-doc'): void;
  (e: 'save'): void;
  (e: 'new-conversation'): void;
  (e: 'open-memory'): void;
  (e: 'open-space'): void;
  (e: 'toggle-products'): void;
  (e: 'abort'): void;
  (e: 'login'): void;
}>();

const titleInput = ref<HTMLInputElement | null>(null);

watch(
  () => props.editingTitle,
  (on) => {
    if (!on) return;
    void nextTick(() => {
      titleInput.value?.focus();
      titleInput.value?.select();
    });
  },
);
</script>

<template>
  <header class="topbar" data-action="topbar">
    <button class="brand" data-action="brand-home" title="回首页" @click="emit('brand-home')">
      <span class="logo">方寸</span>
      <span class="sub">Fangcun</span>
    </button>
    <div class="topbar-center">
      <input
        v-if="editingTitle"
        ref="titleInput"
        :value="titleDraft"
        class="title-input"
        maxlength="120"
        @input="emit('update:titleDraft', ($event.target as HTMLInputElement).value)"
        @keydown.enter.prevent="emit('commit-title')"
        @keydown.esc.prevent="emit('cancel-title')"
        @blur="emit('commit-title')"
      />
      <button
        v-else
        class="doc-title"
        data-action="edit-title"
        :disabled="!hasBundle"
        :title="hasBundle ? '点击改标题' : '先新建文章'"
        @click="emit('start-edit-title')"
      >
        <span class="title-text">{{ bundleName ?? '未打开产物' }}</span>
        <span v-if="hasBundle" class="title-pencil">✎</span>
      </button>
      <span v-if="autosaveError" class="autosave bad">自动保存失败</span>
      <span v-else-if="autosaveAt" class="autosave ok">已保存 {{ autosaveAt }}</span>
    </div>
    <div class="actions">
      <button v-if="view !== 'workspace'" class="ghost" data-action="view-workspace" @click="emit('view-workspace')">
        工作台
      </button>
      <button v-else class="ghost" data-action="view-home" @click="emit('view-home')">首页</button>
      <!-- 工作台（旧三栏）专用：编辑器/稿件操作，首页与写作模式不需要 -->
      <template v-if="view === 'workspace'">
        <button class="primary" data-action="new-article" @click="emit('new-article')">新建文章</button>
        <select
          v-if="drafts.length > 0"
          class="draft-picker"
          data-action="draft-picker"
          :value="currentFilePath ?? ''"
          title="切换稿"
          @change="emit('switch-draft', ($event.target as HTMLSelectElement).value)"
        >
          <option v-for="d in drafts" :key="d.path" :value="d.path">
            v{{ d.version }}{{ d.version === currentDraftVersion ? '（当前）' : '' }}
          </option>
        </select>
        <button class="ghost" data-action="new-draft" :disabled="!hasBundle" @click="emit('new-draft')">另存新稿</button>
        <button class="ghost" @click="emit('open-doc')">打开</button>
        <button class="ghost" data-action="save" @click="emit('save')">保存</button>
        <button class="ghost" data-action="new-conversation" @click="emit('new-conversation')">新对话</button>
        <button class="ghost" data-action="memory" @click="emit('open-memory')">记忆 {{ memoryPending }}</button>
      </template>
      <!-- 全局入口：任何视图都在 -->
      <button class="ghost" data-action="space-open" @click="emit('open-space')">空间</button>
      <button class="ghost" data-action="products" @click="emit('toggle-products')">产物 {{ bundleCount }}</button>
      <button v-if="busy" class="ghost" @click="emit('abort')">停止</button>
      <button v-if="!loggedIn" class="primary" data-action="login-open" @click="emit('login')">登录</button>
      <button v-else class="ghost" data-action="account-chip" :title="`已登录：${accountName}`" @click="emit('login')">
        {{ accountName ? accountName.slice(0, 6) : '账号' }}
      </button>
    </div>
  </header>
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
.topbar {
  flex: 0 0 48px;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 12px;
  border-bottom: 1px solid var(--line);
  background: #fff
}
.brand {
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex-shrink: 0;
  /* M1a：品牌区是「回首页」按钮，清掉按钮默认样式，键盘仍可聚焦 */
  border: 0;
  background: transparent;
  padding: 0;
  font: inherit;
  color: inherit;
  cursor: pointer
}
.brand:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 3px;
  border-radius: 4px
}
.brand .logo {
  font-size: 14px;
  font-weight: 700;
  letter-spacing: 0.02em
}
.brand .sub {
  font-size: 10.5px;
  color: #9ca3af
}
.topbar-center {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px
}
.doc-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 360px;
  padding: 2px 6px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer
}
.doc-title:hover:not(:disabled) {
  border-color: rgba(0, 0, 0, 0.1);
  background: #f9fafb
}
.doc-title:disabled {
  cursor: default;
  opacity: 0.7
}
.title-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap
}
.title-pencil {
  flex-shrink: 0;
  font-size: 11px;
  color: #c4c9d1
}
.doc-title:hover .title-pencil {
  color: var(--brand)
}
.title-input {
  width: 280px;
  max-width: 40vw;
  padding: 3px 6px;
  font: inherit;
  font-size: 12.5px;
  color: var(--text);
  border: 1px solid var(--brand);
  border-radius: 5px;
  outline: none
}
.autosave {
  flex-shrink: 0;
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 4px
}
.autosave.ok {
  color: #0b6b6a;
  background: #f0fbfa
}
.autosave.bad {
  color: #b42318;
  background: #fef3f2
}
.actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 6px
}
.draft-picker {
  height: 28px;
  max-width: 96px;
  padding: 0 4px;
  font-size: 11.5px;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 6px;
  background: #fff;
  color: #374151
}
</style>
