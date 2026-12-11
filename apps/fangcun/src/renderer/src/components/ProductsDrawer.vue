<script setup lang="ts">
/**
 * 产物抽屉（从 App.vue 拆出）。父组件把 bundle/版本映射成纯展示项，组件只负责画与发事件。
 * 数据-action 保持不变（冒烟与用户脚本依赖）：`new-article-drawer` / `version-item` / `.rail-item`。
 */
export interface DrawerBundleItem {
  path: string;
  title: string;
  time: string;
  active: boolean;
}
export interface DrawerVersionItem {
  v: number;
  label: string;
  time: string;
  title: string;
}

defineProps<{
  items: DrawerBundleItem[];
  versions: DrawerVersionItem[];
  draftsCount: number;
  toolCount: number;
}>();

const emit = defineEmits<{
  (e: 'open', path: string): void;
  (e: 'new'): void;
  (e: 'close'): void;
  (e: 'restore', v: number): void;
}>();
</script>

<template>
  <div class="drawer-overlay" data-action="products-drawer" @click.self="emit('close')">
    <aside class="products-drawer" role="dialog" aria-label="产物">
      <header class="drawer-head">
        <strong>产物</strong>
        <div class="drawer-head-actions">
          <button class="mini" data-action="new-article-drawer" @click="emit('new')">＋ 新建</button>
          <button class="mini" @click="emit('close')">关闭</button>
        </div>
      </header>
      <div class="rail-list">
        <button
          v-for="b in items"
          :key="b.path"
          class="rail-item"
          :class="{ active: b.active }"
          :title="b.path"
          @click="emit('open', b.path)"
        >
          <span class="rail-name">{{ b.title }}</span>
          <span class="rail-time">{{ b.time }}</span>
        </button>
        <div v-if="items.length === 0" class="rail-empty">还没有产物<br />点「＋」新建一篇</div>
      </div>
      <div v-if="versions.length > 0" class="rail-versions">
        <div class="rail-sub">版本 {{ versions.length }}（保存即版本）</div>
        <button
          v-for="ver in versions.slice(-5).reverse()"
          :key="ver.v"
          class="rail-item"
          data-action="version-item"
          :title="ver.title"
          @click="emit('restore', ver.v)"
        >
          <span class="rail-name">{{ ver.label }}</span>
          <span class="rail-time">{{ ver.time }}</span>
        </button>
      </div>
      <footer class="drawer-foot">稿 {{ draftsCount }} · 版本 {{ versions.length }} · 工具 {{ toolCount }}</footer>
    </aside>
  </div>
</template>

<style scoped>
.drawer-overlay {
  position: fixed;
  inset: 0;
  z-index: 30;
  display: flex;
  justify-content: flex-end;
  background: rgba(0, 0, 0, 0.08);
}
.products-drawer {
  width: 340px;
  max-width: 86vw;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: #fff;
  border-left: 1px solid rgba(0, 0, 0, 0.08);
  box-shadow: -8px 0 24px rgba(0, 0, 0, 0.06);
}


.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
  font-size: 13px;
}

.drawer-head-actions {
  display: flex;
  gap: 6px;
}

.drawer-foot {
  padding: 8px 14px;
  border-top: 1px solid rgba(0, 0, 0, 0.06);
  font-size: 11px;
  color: #9ca3af;
}

.rail-list {
  flex: 1;
  overflow: auto;
  padding: 6px;
}

.rail-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  text-align: left;
  padding: 7px 9px;
  border: 0;
  border-left: 2px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
}

.rail-item:hover {
  background: #f3f4f6;
}

.rail-item.active {
  background: #fff7ed;
  border-left-color: var(--brand);
}

.rail-name {
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rail-time {
  font-size: 10px;
  color: #9ca3af;
}

.rail-empty {
  padding: 18px 10px;
  font-size: 11.5px;
  line-height: 1.7;
  color: #9ca3af;
}

.rail-sub {
  margin: 10px 12px 4px;
  font-size: 10.5px;
  color: #9ca3af;
}
button.primary,
button.ghost {
  height: 28px;
  padding: 0 10px;
  font-size: 12px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
  line-height: 1;
}

button.primary:hover {
  background: #ea6a0c;
}

button.primary:disabled,
button.ghost:disabled {
  opacity: 0.45;
  cursor: default;
}

button.ghost {
  height: 28px;
  padding: 0 10px;
  font-size: 12px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
  line-height: 1;
}

button.ghost:hover {
  background: #f9fafb;
}

.mini.retry {
  margin-top: 6px;
  border-color: rgba(220, 38, 38, 0.4);
  color: #dc2626;
  background: #fff;
}

.mini:hover {
  background: #fff7ed;
}
</style>
