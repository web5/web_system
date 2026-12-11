<script setup lang="ts">
import type { ModuleDef, ModuleStat } from '../modules/registry';

/**
 * 一张模块卡（spec fangcun-home-modules FR-1/FR-3/FR-4）。
 * 三态：可用（entry=workspace）／即将上线（coming，禁用但可见）／有内容（显示「我空间里 N 篇」）。
 * 不做假数据：没有统计就显示「还没有文件」，不显示编造的推荐。
 */
const props = defineProps<{
  module: ModuleDef;
  stat: ModuleStat;
}>();

const emit = defineEmits<{ (e: 'enter', id: string): void }>();

function click(): void {
  if (props.module.entry === 'coming') return;
  emit('enter', props.module.id);
}
</script>

<template>
  <article
    class="module-card"
    :class="{ coming: module.entry === 'coming' }"
    data-action="module-card"
    :data-module-id="module.id"
    :data-entry="module.entry"
    :tabindex="module.entry === 'coming' ? -1 : 0"
    @click="click"
    @keydown.enter.prevent="click"
    @keydown.space.prevent="click"
  >
    <header class="mc-head">
      <span class="mc-glyph">{{ module.glyph }}</span>
      <h3 class="mc-name">{{ module.name }}</h3>
      <span class="mc-key">{{ module.key }}</span>
    </header>
    <p class="mc-tagline">{{ module.tagline }}</p>
    <p class="mc-meta">
      <template v-if="module.entry === 'coming'">即将上线</template>
      <template v-else-if="stat.count > 0">
        我空间里 {{ stat.count }} 篇<template v-if="stat.recent.length > 0"> · 其中：{{ stat.recent[0] }}</template>
      </template>
      <template v-else>这个模块还没有文件</template>
    </p>
  </article>
</template>

<style scoped>
.module-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 14px 16px;
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  border-radius: 12px;
  background: #fff;
  text-align: left;
  cursor: pointer;
  transition: box-shadow 0.15s ease, transform 0.15s ease, border-color 0.15s ease;
}
.module-card:hover {
  border-color: rgba(249, 115, 22, 0.35);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.06);
  transform: translateY(-1px);
}
.module-card:focus-visible {
  outline: 2px solid var(--brand, #f97316);
  outline-offset: 2px;
}
.module-card.coming {
  cursor: default;
  background: #fafafa;
  box-shadow: none;
  transform: none;
  border-color: var(--line, rgba(0, 0, 0, 0.08));
}
.mc-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.mc-glyph {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 8px;
  background: rgba(14, 165, 164, 0.1);
  color: var(--accent, #0ea5a4);
  font-size: 13px;
  font-weight: 600;
}
.coming .mc-glyph {
  background: rgba(0, 0, 0, 0.05);
  color: var(--text-2, #6b7280);
}
.mc-name {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text, #1a1a1f);
}
.mc-key {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-2, #6b7280);
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  border-radius: 4px;
  padding: 0 4px;
}
.mc-tagline {
  margin: 0;
  font-size: 12.5px;
  color: var(--text-2, #6b7280);
  line-height: 1.45;
}
.mc-meta {
  margin: 0;
  font-size: 11.5px;
  color: #9aa3af;
}
</style>
