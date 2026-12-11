<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ChangeMarker } from '../modules/changes';

/**
 * 改动刻度（spec fangcun-writing-mode FR-4/FR-5）。
 *
 * 纯展示 + 事件：位置由 `computeChangeMarkers` 算好传进来，本组件不碰编辑器。
 * 点击刻度 = 跳到该段并选中；选中后出现「接受 / 拒绝」——符合「逐处确认」的口径。
 */
const props = defineProps<{
  markers: ChangeMarker[];
  busy: boolean;
}>();

const emit = defineEmits<{
  (e: 'jump', key: string): void;
  (e: 'accept', key: string): void;
  (e: 'reject', key: string): void;
  (e: 'acceptAll'): void;
  (e: 'rejectAll'): void;
}>();

const activeKey = ref<string | null>(null);

const pendingMarkers = computed(() => props.markers.filter((m) => m.status === 'pending' || m.status === 'stale'));
const active = computed(() => props.markers.find((m) => m.key === activeKey.value) ?? null);

function pick(marker: ChangeMarker): void {
  activeKey.value = marker.key;
  emit('jump', marker.key);
}

function accept(): void {
  if (!active.value) return;
  emit('accept', active.value.key);
  activeKey.value = null;
}

function reject(): void {
  if (!active.value) return;
  emit('reject', active.value.key);
  activeKey.value = null;
}
</script>

<template>
  <aside class="cg" data-action="cg-root">
    <header class="cg-head">
      <span class="cg-count" :class="{ zero: pendingMarkers.length === 0 }">{{ pendingMarkers.length }}</span>
      <span class="cg-label">处待定</span>
    </header>

    <div class="cg-track">
      <button
        v-for="m in markers"
        :key="m.key"
        class="cg-marker"
        :class="[m.status, { active: m.key === activeKey }]"
        :style="{ top: `${m.top}%` }"
        :title="m.label"
        data-action="cg-marker"
        :data-status="m.status"
        :data-para="m.paraIndex"
        @click="pick(m)"
      >
        <span v-if="m.count > 1" class="cg-badge">{{ m.count }}</span>
      </button>
      <p v-if="markers.length === 0" class="cg-empty">暂无改动</p>
    </div>

    <div v-if="active" class="cg-actions" data-action="cg-actions">
      <p class="cg-actions-note">{{ active.label }}</p>
      <div class="cg-actions-row">
        <button class="cg-btn primary" data-action="cg-accept" :disabled="busy" @click="accept">接受</button>
        <button class="cg-btn" data-action="cg-reject" :disabled="busy" @click="reject">拒绝</button>
      </div>
    </div>

    <footer v-if="pendingMarkers.length > 1" class="cg-foot">
      <button class="cg-btn" data-action="cg-accept-all" :disabled="busy" @click="emit('acceptAll')">全接受</button>
      <button class="cg-btn ghost" data-action="cg-reject-all" :disabled="busy" @click="emit('rejectAll')">全拒绝</button>
    </footer>
  </aside>
</template>

<style scoped>
.cg {
  width: 92px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 10px 6px;
  border-left: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  background: #fcfcfd;
}
.cg-head {
  display: flex;
  align-items: baseline;
  gap: 3px;
}
.cg-count {
  font-size: 16px;
  font-weight: 650;
  color: var(--brand, #f97316);
}
.cg-count.zero {
  color: #c4c9d1;
}
.cg-label {
  font-size: 10.5px;
  color: var(--text-2, #6b7280);
}
.cg-track {
  position: relative;
  flex: 1;
  width: 100%;
  min-height: 120px;
}
.cg-marker {
  position: absolute;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 40px;
  height: 5px;
  border: 0;
  border-radius: 3px;
  cursor: pointer;
  padding: 0;
}
.cg-marker.pending {
  background: rgba(249, 115, 22, 0.75);
}
.cg-marker.stale {
  background: #dc2626;
}
.cg-marker.accepted {
  background: #16a34a;
}
.cg-marker.rejected {
  background: #d1d5db;
}
.cg-marker.active {
  outline: 2px solid rgba(249, 115, 22, 0.35);
  outline-offset: 2px;
  height: 7px;
}
.cg-badge {
  position: absolute;
  right: -9px;
  top: -8px;
  font-size: 9px;
  color: #6b7280;
  background: #fff;
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  border-radius: 6px;
  padding: 0 3px;
}
.cg-empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0;
  font-size: 10.5px;
  color: #9aa3af;
}
.cg-actions {
  width: 100%;
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  border-radius: 8px;
  padding: 6px;
  background: #fff;
}
.cg-actions-note {
  margin: 0 0 5px;
  font-size: 10px;
  color: var(--text-2, #6b7280);
  line-height: 1.35;
}
.cg-actions-row,
.cg-foot {
  display: flex;
  gap: 4px;
}
.cg-foot {
  width: 100%;
  flex-wrap: wrap;
}
.cg-btn {
  flex: 1;
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  background: #fff;
  border-radius: 6px;
  padding: 4px 6px;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}
.cg-btn.primary {
  border-color: var(--brand, #f97316);
  color: var(--brand, #f97316);
}
.cg-btn.ghost {
  color: var(--text-2, #6b7280);
}
.cg-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>
