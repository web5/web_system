<script setup lang="ts">
/**
 * 状态栏（从 App.vue 拆出，spec fangcun-shell FR-10「单文件 ≤600 行」的第一步）。
 * 纯展示：所有文案由父组件算好传进来，组件不做业务。
 */
defineProps<{
  busy: boolean;
  status: string;
  agentState: string;
  usageText?: string | null;
  spaceName?: string | null;
  spaceRoot?: string;
  envText: string;
  configText: string;
  configPath: string;
}>();
</script>

<template>
  <footer class="statusbar" data-action="statusbar">
    <span class="dot" :class="{ busy }" />
    <span class="status-text">{{ status }}</span>
    <span class="sep">|</span>
    <span>{{ agentState }}</span>
    <template v-if="usageText">
      <span class="sep">|</span>
      <span class="muted">{{ usageText }}</span>
    </template>
    <template v-if="spaceName">
      <span class="sep">|</span>
      <span class="muted" :title="spaceRoot">空间 {{ spaceName }}</span>
    </template>
    <span class="spacer" />
    <span class="muted">{{ envText }}</span>
    <span class="sep">|</span>
    <span class="muted pathhint" :title="configPath">{{ configText }}</span>
  </footer>
</template>

<style scoped>
.statusbar {
  flex: 0 0 26px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  font-size: 10.5px;
  color: var(--text-2);
  border-top: 1px solid var(--line);
  background: #fafafa;
}

.status-text {
  max-width: 46%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dot {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
}

.dot.busy {
  background: var(--brand);
}

.sep {
  color: #d1d5db;
}

.spacer {
  flex: 1;
}

.muted {
  color: #9ca3af;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pathhint {
  max-width: 30%;
}
</style>
