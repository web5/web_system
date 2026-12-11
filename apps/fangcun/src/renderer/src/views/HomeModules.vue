<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import ModuleCard from '../components/ModuleCard.vue';
import SmartnessDrawer from '../components/SmartnessDrawer.vue';
import type { SmartnessView } from '../../../shared/types';
import { MODULES, type ModuleId, type ModuleStat } from '../modules/registry';

/**
 * 模块工作台（spec fangcun-home-modules）。
 *
 * 口径：
 *   - 首屏只回答「我能干什么」：7 张卡 + 聪明度卡位，不摆文件树（目录在「空间浏览」里）；
 *   - 推荐/统计没数据时显示空态，不用假数据充数（B6）；
 *   - 键盘 1–7 直达（FR-8），输入框聚焦时不抢键。
 */
const props = defineProps<{
  workspaceName?: string;
  fileCount: number;
  spaceReady: boolean;
  stats: Record<ModuleId, ModuleStat>;
  snapshot?: SmartnessView | null;
}>();

const detailOpen = ref(false);
const scored = computed(() => typeof props.snapshot?.score === 'number');
const headline = computed(() => (scored.value ? (props.snapshot?.score ?? 0).toFixed(0) : '—'));
const indexContribution = computed(() => props.snapshot?.dims?.index?.contribution ?? null);
const deltaText = computed(() => {
  const dim = props.snapshot?.dims?.index;
  if (!dim || dim.delta === null) return '';
  if (Math.abs(dim.delta) < 2) return '基本持平';
  return dim.delta > 0 ? `▲ ${dim.delta.toFixed(1)}` : `▼ ${Math.abs(dim.delta).toFixed(1)}`;
});

const emit = defineEmits<{ (e: 'enter', id: string): void; (e: 'openSpace'): void }>();

function onKeydown(e: KeyboardEvent): void {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const el = e.target as HTMLElement | null;
  const tag = el?.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || el?.isContentEditable) return;
  const hit = MODULES.find((m) => m.key === e.key);
  if (!hit || hit.entry === 'coming') return;
  e.preventDefault();
  emit('enter', hit.id);
}

onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <section class="home" data-view="home">
    <header class="home-head">
      <div class="hh-left">
        <h1 class="hh-title">今天做什么</h1>
        <p class="hh-sub">
          <template v-if="spaceReady">{{ workspaceName ?? '方寸空间' }} · 收录 {{ fileCount }} 个文件</template>
          <template v-else>还没有选择空间 · 先完成首启引导</template>
        </p>
      </div>
      <div class="hh-actions">
        <button class="btn ghost" data-action="home-space" :disabled="!spaceReady" @click="emit('openSpace')">
          空间浏览
        </button>
      </div>
    </header>

    <!-- 聪明度（18 号）：没数据不给分；有数据给总分 + 索引贡献，点开看 5 维明细 -->
    <div
      class="smartness"
      data-action="smartness-card"
      :data-state="scored ? 'scored' : 'building'"
      @click="props.snapshot ? (detailOpen = true) : undefined"
    >
      <div class="sm-score" :class="{ zero: !scored }">{{ headline }}</div>
      <div class="sm-body">
        <strong class="sm-title">
          今日聪明度
          <span v-if="deltaText" class="sm-delta" :class="{ up: (props.snapshot?.dims?.index?.delta ?? 0) > 0 }">{{ deltaText }}</span>
        </strong>
        <p class="sm-note">
          <template v-if="scored">
            口径 {{ props.snapshot?.scope }} 维 ·
            <span v-if="indexContribution !== null">空间索引贡献 {{ indexContribution > 0 ? '+' : '' }}{{ indexContribution.toFixed(1) }} 分 · </span>
            相对过去 7 天
          </template>
          <template v-else>数据还不够（检索/评测跑过之后才给分，先不编数字）</template>
        </p>
      </div>
      <span v-if="props.snapshot" class="sm-hint" data-action="smartness-detail">明细</span>
    </div>

    <SmartnessDrawer v-if="detailOpen && props.snapshot" :snapshot="props.snapshot" @close="detailOpen = false" />

    <div class="grid">
      <ModuleCard
        v-for="m in MODULES"
        :key="m.id"
        :module="m"
        :stat="props.stats[m.id] ?? { count: 0, recent: [] }"
        @enter="(id) => emit('enter', id)"
      />
    </div>

    <footer class="home-foot">按 1–7 直接进入 · 目录与文件都在「空间浏览」里（⌘⇧O）</footer>
  </section>
</template>

<style scoped>
.home {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 28px 32px 40px;
  background: #fff;
}
.home-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 18px;
}
.hh-title {
  margin: 0 0 4px;
  font-size: 22px;
  font-weight: 650;
  color: var(--text, #1a1a1f);
}
.hh-sub {
  margin: 0;
  font-size: 12.5px;
  color: var(--text-2, #6b7280);
}
.btn {
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  background: #fff;
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 12.5px;
  color: var(--text, #1a1a1f);
  cursor: pointer;
}
.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.btn.ghost:hover:not(:disabled) {
  border-color: rgba(249, 115, 22, 0.4);
  color: var(--brand, #f97316);
}
.smartness {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 16px;
  margin-bottom: 20px;
  border: 1px solid var(--line, rgba(0, 0, 0, 0.08));
  border-radius: 12px;
  background: linear-gradient(180deg, #fff, #fbfbfc);
}
.sm-score {
  font-size: 26px;
  font-weight: 650;
  color: #c4c9d1;
  min-width: 42px;
  text-align: center;
}
.sm-body {
  flex: 1;
  min-width: 0;
}
.sm-title {
  font-size: 13px;
  color: var(--text, #1a1a1f);
}
.sm-note {
  margin: 2px 0 0;
  font-size: 11.5px;
  color: var(--text-2, #6b7280);
}
.sm-hint {
  font-size: 12px;
  color: var(--text-2, #6b7280);
  cursor: pointer;
}
.sm-delta {
  margin-left: 6px;
  font-size: 12px;
  font-weight: 500;
  color: #6b7280;
}
.sm-delta.up {
  color: #16a34a;
}
.sm-score.zero {
  color: #c4c9d1;
}
.smartness {
  cursor: pointer;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 14px;
}
.home-foot {
  margin-top: 22px;
  font-size: 11.5px;
  color: #9aa3af;
}
</style>
