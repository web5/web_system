<script setup lang="ts">
import type { SmartnessView } from '../../../shared/types';

/**
 * 聪明度明细（spec fangcun-smartness FR-5/FR-6）。
 *
 * 只读展示：总分 + 5 维（缺数据显示「数据不足」，不是 0 分）+ 归因三段（结论/证据/操作提示）。
 * 不在这里做任何计算 —— 分数由主进程算好，UI 只负责说人话。
 */
const props = defineProps<{
  snapshot: SmartnessView;
}>();

const emit = defineEmits<{ (e: 'close'): void }>();

const DIM_LABELS: Record<string, string> = {
  index: '找得到（空间索引）',
  evidence: '答得准（证据）',
  memory: '记得住（记忆）',
  draft: '少返工（成稿）',
  stability: '不中断（稳定）',
};

function pct(n: number): string {
  return `${Math.round(n * 100)}%`;
}

function fmtScore(n: number | null): string {
  return n === null ? '数据不足' : n.toFixed(1);
}

function fmtDelta(d: number | null): string {
  if (d === null) return '基线积累中';
  if (Math.abs(d) < 2) return '基本持平';
  return d > 0 ? `▲ ${d.toFixed(1)}` : `▼ ${Math.abs(d).toFixed(1)}`;
}

function fmtContrib(c: number | null): string {
  if (c === null) return '—';
  return c > 0 ? `+${c.toFixed(1)} 分` : `${c.toFixed(1)} 分`;
}

function when(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(t).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
</script>

<template>
  <div class="sm-overlay" data-action="smartness-drawer" @click.self="emit('close')">
    <div class="sm-panel">
      <header class="sm-head">
        <div>
          <h2 class="sm-title">今日聪明度 {{ fmtScore(props.snapshot.score) }}</h2>
          <p class="sm-sub">
            相对你自己过去 7 天 · 口径 {{ props.snapshot.scope }} 维 · 模型版本 {{ props.snapshot.scoreModel }}
          </p>
        </div>
        <button class="sm-close" data-action="smartness-close" @click="emit('close')">✕</button>
      </header>

      <table class="sm-dims">
        <thead>
          <tr>
            <th>维度</th>
            <th>今日</th>
            <th>基线</th>
            <th>变化</th>
            <th>贡献</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(dim, id) in props.snapshot.dims" :key="id" :data-dim="id">
            <td class="sm-dim-name">{{ DIM_LABELS[id] ?? id }}</td>
            <td>{{ fmtScore(dim.score) }}</td>
            <td>{{ dim.baseline === null ? '—' : dim.baseline.toFixed(1) }}</td>
            <td :class="{ up: (dim.delta ?? 0) > 0, down: (dim.delta ?? 0) < 0 }">{{ fmtDelta(dim.delta) }}</td>
            <td>{{ fmtContrib(dim.contribution) }}</td>
          </tr>
        </tbody>
      </table>

      <section class="sm-block">
        <h3>今日样本</h3>
        <p class="sm-samples">
          检索 {{ props.snapshot.samples.search ?? 0 }} 次 · 被引用 {{ props.snapshot.samples.hitUsed ?? 0 }} 处 ·
          引用核对 {{ props.snapshot.samples.citationTotal ?? 0 }} 处 · 对话回合 {{ props.snapshot.samples.turnTotal ?? 0 }}
        </p>
      </section>

      <section v-if="props.snapshot.drivers.length > 0" class="sm-block">
        <h3>这次变了什么（关联，不是因果）</h3>
        <ul class="sm-drivers">
          <li v-for="(d, i) in props.snapshot.drivers" :key="i">
            <span class="sm-when">{{ when(d.at) }}</span>
            <span class="sm-kind">{{ d.kind }}</span>
            <span class="sm-detail">{{ d.detail }}</span>
          </li>
        </ul>
      </section>

      <footer class="sm-foot">
        <p v-for="(c, i) in props.snapshot.caveats" :key="i" class="sm-caveat">{{ c }}</p>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.sm-overlay {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(17, 24, 39, 0.28);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px;
}
.sm-panel {
  width: 680px;
  max-width: 94vw;
  max-height: 86vh;
  overflow: auto;
  background: #fff;
  border-radius: 14px;
  padding: 18px 22px 14px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.2);
}
.sm-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.sm-title {
  margin: 0 0 4px;
  font-size: 18px;
}
.sm-sub {
  margin: 0;
  font-size: 11.5px;
  color: #6b7280;
}
.sm-close {
  border: 0;
  background: transparent;
  font-size: 14px;
  color: #6b7280;
  cursor: pointer;
}
.sm-dims {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
  margin-bottom: 14px;
}
.sm-dims th {
  text-align: left;
  font-weight: 600;
  color: #6b7280;
  border-bottom: 1px solid rgba(0, 0, 0, 0.08);
  padding: 6px 4px;
  font-size: 11.5px;
}
.sm-dims td {
  padding: 7px 4px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.05);
}
.sm-dim-name {
  color: #1a1a1f;
}
.up {
  color: #16a34a;
}
.down {
  color: #dc2626;
}
.sm-block h3 {
  margin: 14px 0 6px;
  font-size: 12.5px;
  color: #1a1a1f;
}
.sm-samples,
.sm-detail {
  margin: 0;
  font-size: 12px;
  color: #6b7280;
}
.sm-drivers {
  margin: 0;
  padding-left: 16px;
  font-size: 12px;
  color: #374151;
}
.sm-drivers li {
  margin: 3px 0;
}
.sm-when {
  color: #9ca3af;
  margin-right: 6px;
}
.sm-kind {
  display: inline-block;
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 4px;
  padding: 0 4px;
  margin-right: 6px;
  font-size: 10.5px;
  color: #6b7280;
}
.sm-foot {
  margin-top: 14px;
  border-top: 1px solid rgba(0, 0, 0, 0.06);
  padding-top: 8px;
}
.sm-caveat {
  margin: 2px 0;
  font-size: 10.5px;
  color: #9ca3af;
}
</style>
