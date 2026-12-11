<script setup lang="ts">
/**
 * 左侧空间目录（从 App.vue 拆出，spec fangcun-shell FR-10）。
 * 只画树与用户菜单；树数据、展开状态、登录态都在 App，组件收 props 发事件。
 */
export interface TreeNodeLike {
  name: string;
  path: string;
  type: 'dir' | 'file';
}
export interface TreeRowLike {
  node: TreeNodeLike;
  depth: number;
}

defineProps<{
  workspaceName?: string | null;
  hasWorkspace: boolean;
  rows: TreeRowLike[];
  expanded: Set<string>;
  authName: string;
  loggedIn: boolean;
  hasAccount: boolean;
  menuOpen: boolean;
}>();

const emit = defineEmits<{
  (e: 'refresh'): void;
  (e: 'toggle-dir', path: string): void;
  (e: 'open-file', path: string): void;
  (e: 'toggle-menu'): void;
  (e: 'login'): void;
  (e: 'register'): void;
  (e: 'settings'): void;
  (e: 'logout'): void;
}>();
</script>

<template>
  <aside class="sidebar" data-action="sidebar">
    <div class="sidebar-head">
      <span class="sidebar-title">{{ workspaceName ?? '方寸空间' }}</span>
      <button class="mini" title="刷新文件树" data-action="refresh-tree" @click="emit('refresh')">↻</button>
    </div>
    <div class="tree">
      <button
        v-for="row in rows"
        :key="row.node.path"
        class="tree-row"
        :class="{ dir: row.node.type === 'dir' }"
        :style="{ paddingLeft: `${10 + row.depth * 14}px` }"
        :title="row.node.path"
        @click="row.node.type === 'dir' ? emit('toggle-dir', row.node.path) : emit('open-file', row.node.path)"
      >
        <span class="tree-icon">{{
          row.node.type === 'dir' ? (expanded.has(row.node.path) ? '▾' : '▸') : '·'
        }}</span>
        <span class="tree-name">{{ row.node.name }}</span>
      </button>
      <div v-if="rows.length === 0" class="tree-empty">
        {{ hasWorkspace ? '空间里还没有文件' : '先选择空间' }}
      </div>
    </div>
    <div class="sidebar-foot">
      <button class="user-chip" data-action="user-menu" @click="emit('toggle-menu')">
        <span class="avatar">{{ authName ? authName.slice(0, 1) : '?' }}</span>
        <span class="user-name">{{ authName || '未登录' }}</span>
      </button>
      <div v-if="menuOpen" class="user-menu">
        <template v-if="!loggedIn">
          <button data-action="login" @click="emit('login')">登录</button>
          <button v-if="!hasAccount" data-action="register" @click="emit('register')">注册</button>
        </template>
        <button data-action="settings" @click="emit('settings')">设置</button>
        <button v-if="loggedIn" data-action="logout" @click="emit('logout')">退出登录</button>
      </div>
    </div>
  </aside>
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
.sidebar {
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: #fcfcfd;
  border-right: 1px solid var(--line)
}
.sidebar-head {
  flex: 0 0 38px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 10px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.05)
}
.sidebar-title {
  font-size: 11.5px;
  color: #6b7280;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap
}
.tree {
  flex: 1;
  overflow: auto;
  padding: 6px
}
.tree-row {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding: 4px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  text-align: left;
  font-size: 12px;
  color: var(--text);
  cursor: pointer
}
.tree-row:hover {
  background: #f3f4f6
}
.tree-row.dir {
  font-weight: 600
}
.tree-icon {
  width: 10px;
  color: #9ca3af;
  flex: 0 0 10px
}
.tree-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap
}
.tree-empty {
  padding: 12px;
  font-size: 11px;
  color: #9ca3af
}
.sidebar-foot {
  position: relative;
  border-top: 1px solid rgba(0, 0, 0, 0.06);
  padding: 8px
}
.user-chip {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  cursor: pointer
}
.user-chip:hover {
  background: #f3f4f6
}
.avatar {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: #e5e7eb;
  color: #6b7280;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px
}
.user-name {
  font-size: 12px;
  color: #6b7280
}
.user-menu {
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: 52px;
  z-index: 20;
  background: #fff;
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.08);
  padding: 4px
}
.user-menu button {
  display: block;
  width: 100%;
  padding: 7px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  text-align: left;
  font-size: 12px;
  cursor: pointer
}
.user-menu button:hover:not(:disabled) {
  background: #f5f5f5
}
.user-menu button:disabled {
  color: #9ca3af;
  cursor: default
}
</style>
