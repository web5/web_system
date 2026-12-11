<script setup lang="ts">
/** 记忆抽屉（从 App.vue 拆出）。数据与决策在父组件，本组件只画与发事件。 */
export interface MemoryItemLike {
  id: string;
  text: string;
  kind: string;
  confidence: string;
  sensitivity: string;
}

defineProps<{ pending: MemoryItemLike[]; active: MemoryItemLike[]; busy: boolean }>();
const emit = defineEmits<{
  (e: 'refresh'): void;
  (e: 'close'): void;
  (e: 'decide', item: MemoryItemLike, action: 'confirm' | 'reject' | 'forget'): void;
}>();
</script>

<template>
  <div class="drawer-overlay" data-action="memory-drawer" @click.self="emit('close')">
    <aside class="products-drawer memory-drawer" role="dialog" aria-label="记忆">
      <header class="drawer-head">
        <strong>记忆</strong>
        <div class="drawer-head-actions">
          <button class="mini" @click="emit('refresh')">刷新</button>
          <button class="mini" @click="emit('close')">关闭</button>
        </div>
      </header>
      <div class="memory-body">
        <section class="memory-section">
          <h3>待确认 {{ pending.length }}</h3>
          <div v-if="pending.length === 0" class="memory-empty">没有待确认的记忆</div>
          <div v-for="m in pending" :key="m.id" class="memory-item">
            <div class="memory-text">{{ m.text }}</div>
            <div class="memory-meta">
              {{ m.kind }} · {{ m.confidence }}<span v-if="m.sensitivity === 'sensitive'"> · sensitive</span>
            </div>
            <div class="memory-actions">
              <button class="mini" :disabled="busy" @click="emit('decide', m, 'reject')">忽略</button>
              <button class="primary" :disabled="busy" @click="emit('decide', m, 'confirm')">确认</button>
            </div>
          </div>
        </section>
        <section class="memory-section">
          <h3>已记住 {{ active.length }}</h3>
          <div v-if="active.length === 0" class="memory-empty">AI 还没有记住任何东西</div>
          <div v-for="m in active" :key="m.id" class="memory-item">
            <div class="memory-text">{{ m.text }}</div>
            <div class="memory-meta">
              {{ m.kind }} · {{ m.confidence }}<span v-if="m.sensitivity === 'sensitive'"> · sensitive</span>
              <button class="mini memory-del" :disabled="busy" @click="emit('decide', m, 'forget')">删除</button>
            </div>
          </div>
        </section>
      </div>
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
.memory-drawer {
  width: 380px;
}

.memory-body {
  flex: 1;
  overflow: auto;
  padding: 10px 12px 16px;
}

.memory-section h3 {
  margin: 10px 0 6px;
  font-size: 11.5px;
  color: #6b7280;
  font-weight: 600;
}

.memory-section h3 {
  margin: 10px 0 6px;
  font-size: 11.5px;
  color: #6b7280;
  font-weight: 600;
}

.memory-empty {
  font-size: 11.5px;
  color: #9ca3af;
  padding: 6px 0;
}

.memory-item {
  border: 1px solid rgba(0, 0, 0, 0.07);
  border-radius: 8px;
  padding: 8px 10px;
  margin-bottom: 8px;
  background: #fff;
}

.memory-text {
  font-size: 12.5px;
  line-height: 1.6;
}

.memory-meta {
  margin-top: 4px;
  font-size: 10.5px;
  color: #9ca3af;
  display: flex;
  align-items: center;
  gap: 8px;
}

.memory-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 6px;
}

.memory-del {
  margin-left: auto;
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
