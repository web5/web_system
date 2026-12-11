<script setup lang="ts">
/** 首启三步（语言 / 目录 / 就绪）（从 App.vue 拆出）。状态与动作在 App，组件只画。 */
export interface ScaffoldViewLike {
  key: string;
  path: string;
  purpose: string;
  userEditable: boolean;
}

defineProps<{
  step: 'language' | 'directory' | 'ready';
  locale: 'zh-CN' | 'en-US';
  pickedDir: string | null;
  busy: boolean;
  error: string | null;
  spaceRoot?: string | null;
  scaffold: ScaffoldViewLike[];
  aiReadLabel: (e: ScaffoldViewLike) => string;
  aiWriteLabel: (e: ScaffoldViewLike) => string;
}>();

const emit = defineEmits<{
  (e: 'choose-locale', locale: 'zh-CN' | 'en-US'): void;
  (e: 'pick-dir'): void;
  (e: 'init'): void;
  (e: 'finish'): void;
}>();
</script>

<template>
  <div class="onboarding" data-action="onboarding">
    <div class="ob-card">
      <header class="ob-head">
        <span class="ob-logo">方寸 <span>Fangcun</span></span>
        <span class="ob-step">{{ step === 'language' ? '1 / 3' : step === 'directory' ? '2 / 3' : '3 / 3' }}</span>
      </header>

      <section v-if="step === 'language'" class="ob-body">
        <h2>选择语言</h2>
        <p class="ob-note">目录名会按这个语言生成；之后切换界面语言不会改目录名。</p>
        <div class="ob-langs">
          <button class="ob-lang" :class="{ active: locale === 'zh-CN' }" @click="emit('choose-locale', 'zh-CN')">
            <strong>中文</strong>
            <span>00-中枢 / 10-工作与办公 / 20-知识资产 …</span>
          </button>
          <button class="ob-lang" :class="{ active: locale === 'en-US' }" @click="emit('choose-locale', 'en-US')">
            <strong>English</strong>
            <span>00-Hub / 10-Work / 20-Knowledge …</span>
          </button>
        </div>
      </section>

      <section v-else-if="step === 'directory'" class="ob-body">
        <h2>选择你的空间目录</h2>
        <p class="ob-note">方寸会在这个目录里创建「方寸空间」并读写文件。建议选一个长期沉淀资料的地方。</p>
        <div class="ob-path"><code>{{ pickedDir ?? '还没有选择目录' }}</code></div>
        <div class="ob-actions">
          <button class="ghost" @click="emit('pick-dir')">选择目录</button>
          <button class="primary" :disabled="!pickedDir || busy" @click="emit('init')">
            {{ busy ? '初始化中…' : '初始化空间' }}
          </button>
        </div>
        <p v-if="error" class="ob-error">{{ error }}</p>
      </section>

      <section v-else class="ob-body">
        <h2>空间已就绪</h2>
        <p class="ob-note">{{ spaceRoot }}</p>
        <div class="ob-table">
          <table>
            <thead>
              <tr><th>路径</th><th>用途</th><th>AI 读</th><th>AI 写</th><th>人可改</th></tr>
            </thead>
            <tbody>
              <tr v-for="e in scaffold" :key="e.key">
                <td><code>{{ e.path }}</code></td>
                <td>{{ e.purpose }}</td>
                <td>{{ aiReadLabel(e) }}</td>
                <td>{{ aiWriteLabel(e) }}</td>
                <td>{{ e.userEditable ? '✓' : '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="ob-actions">
          <button class="primary" data-action="onboarding-done" @click="emit('finish')">开始使用</button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
button.primary { border: 1px solid var(--brand); background: var(--brand); color: #fff; border-radius: 6px; padding: 6px 12px; font-size: 12.5px; cursor: pointer; }
button.primary:hover { background: #ea6a0c; }
button.primary:disabled { opacity: 0.5; cursor: not-allowed; }
button.ghost { border: 1px solid rgba(0, 0, 0, 0.12); background: #fff; color: #374151; border-radius: 6px; padding: 6px 12px; font-size: 12.5px; cursor: pointer; }
button.ghost:hover { background: #f9fafb; }
.login-overlay {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.18)
}
.login-card {
  width: 360px;
  max-width: 90vw;
  background: #fff;
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 12px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.12);
  padding: 20px
}
.login-card h2 {
  margin: 0 0 6px;
  font-size: 17px
}
.login-note {
  margin: 0 0 14px;
  font-size: 11.5px;
  line-height: 1.6;
  color: #6b7280
}
.login-tip {
  margin: 0 0 12px;
  font-size: 11px;
  line-height: 1.6;
  color: #8a8f98
}
.login-or {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 12px;
  font-size: 11px;
  color: #9aa0a6
}
.login-or::before {
  content: '';
  flex: 1;
  height: 1px;
  background: rgba(0, 0, 0, 0.08)
}
.login-or::after {
  content: '';
  flex: 1;
  height: 1px;
  background: rgba(0, 0, 0, 0.08)
}
.login-field {
  display: block;
  margin-bottom: 10px
}
.login-field span {
  display: block;
  margin-bottom: 4px;
  font-size: 11px;
  color: #6b7280
}
.login-field input {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 7px;
  font-size: 13px;
  outline: none
}
.login-field input:focus {
  border-color: var(--brand)
}
.login-error {
  margin: 6px 0 0;
  font-size: 11.5px;
  color: #dc2626
}
.login-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px
}
.onboarding {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #fff
}
.ob-card {
  width: 820px;
  max-width: 94vw;
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 14px;
  box-shadow: 0 18px 60px rgba(0, 0, 0, 0.08);
  overflow: hidden
}
.ob-head {
  flex: 0 0 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 20px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06)
}
.ob-logo {
  font-size: 15px;
  font-weight: 700
}
.ob-logo span {
  margin-left: 6px;
  font-size: 11px;
  font-weight: 400;
  color: #9ca3af
}
.ob-step {
  font-size: 11px;
  color: #9ca3af
}
.ob-body {
  padding: 24px;
  overflow: auto
}
.ob-body h2 {
  margin: 0 0 8px;
  font-size: 20px
}
.ob-note {
  margin: 0 0 16px;
  font-size: 12.5px;
  line-height: 1.7;
  color: #6b7280
}
.ob-langs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px
}
.ob-lang {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 18px;
  text-align: left;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 10px;
  background: #fff;
  cursor: pointer
}
.ob-lang:hover {
  border-color: var(--brand);
  background: #fff7ed
}
.ob-lang.active {
  border-color: var(--brand);
  background: #fff7ed
}
.ob-lang strong {
  font-size: 15px
}
.ob-lang span {
  font-size: 11px;
  color: #9ca3af;
  line-height: 1.6
}
.ob-path {
  padding: 12px;
  border-radius: 8px;
  background: #f9fafb;
  border: 1px solid rgba(0, 0, 0, 0.06)
}
.ob-path code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  color: #374151;
  word-break: break-all
}
.ob-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 16px
}
.ob-error {
  margin: 10px 0 0;
  font-size: 12px;
  color: #dc2626
}
.ob-table {
  max-height: 46vh;
  overflow: auto;
  border: 1px solid rgba(0, 0, 0, 0.06);
  border-radius: 8px
}
.ob-table table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px
}
.ob-table th {
  padding: 7px 10px;
  text-align: left;
  border-bottom: 1px solid rgba(0, 0, 0, 0.05);
  vertical-align: top
}
.ob-table td {
  padding: 7px 10px;
  text-align: left;
  border-bottom: 1px solid rgba(0, 0, 0, 0.05);
  vertical-align: top
}
.ob-table th {
  position: sticky;
  top: 0;
  background: #fafafa;
  color: #6b7280;
  font-weight: 600
}
.ob-table code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  color: #374151
}
</style>
