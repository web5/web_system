<script setup lang="ts">
/**
 * 设置抽屉（从 App.vue 拆出，spec fangcun-shell FR-10）。
 * 表单对象由父组件持有（直接传引用，v-model 改属性）；保存/重置/关闭都是事件。
 */
export interface SettingsFormLike {
  credentialMode: 'platform' | 'own';
  baseUrl: string;
  model: string;
  evalModel: string;
  token: string;
  trialQuotaTokens: number;
  indexRootsText: string;
}
export interface SettingsViewLike {
  hasToken: boolean;
  configPath: string;
  tokenSource: string;
  credentialPath: string;
  trialQuotaTokens: number;
  artifactsDir: string;
  indexPath: string;
}
export interface UsageViewLike {
  total: number;
  remaining: number;
  ledger?: { calls: number };
}
export interface WorkspaceViewLike {
  name: string;
  spaceRoot: string;
}

defineProps<{
  form: SettingsFormLike;
  settings: SettingsViewLike | null;
  usage: UsageViewLike | null;
  workspace: WorkspaceViewLike | null;
  saving: boolean;
  msg: string | null;
  formatTokens: (n: number | null | undefined) => string;
}>();

const emit = defineEmits<{
  (e: 'save'): void;
  (e: 'reset-usage'): void;
  (e: 'close'): void;
}>();
</script>

<template>
  <div class="settings-overlay" data-action="settings-drawer" @click.self="emit('close')">
    <aside class="settings-panel" role="dialog" aria-label="设置">
      <header class="sp-head">
        <h2>设置</h2>
        <button class="mini" @click="emit('close')">关闭</button>
      </header>
      <div class="sp-body">
        <section class="sp-section">
          <h3>模型凭证</h3>
          <label class="sp-radio">
            <input v-model="form.credentialMode" type="radio" value="platform" />
            平台统一体验账号
          </label>
          <p class="sp-note">用平台额度，按 token 本机计量（不是账单）。额度用完再决定要不要开通自己的账户。</p>
          <label class="sp-radio">
            <input v-model="form.credentialMode" type="radio" value="own" />
            我自己的 Token 账户
          </label>
          <div v-if="form.credentialMode === 'own'" class="sp-form">
            <label>Base URL<input v-model="form.baseUrl" placeholder="https://tokenhub.tencentmaas.com/v1" /></label>
            <label>模型<input v-model="form.model" placeholder="deepseek-v4-pro" /></label>
            <label>
              API Key
              <input
                v-model="form.token"
                type="password"
                :placeholder="settings?.hasToken ? '已保存（留空则不修改）' : '粘贴你的 Key'"
              />
            </label>
            <label>
              评测出题模型（可选）
              <input v-model="form.evalModel" placeholder="留空 = 用主模型；建议填便宜快的，如 deepseek-chat" />
            </label>
            <p class="sp-note">出题/校验是大批量低成本调用，用快模型更省时省钱；判分完全本地、不花模型钱。</p>
            <p class="sp-warn">Key 以明文保存在 <code>{{ settings?.configPath }}</code>（权限 600），只留在本机。</p>
          </div>
          <p v-else class="sp-note">
            当前凭证来源：<code>{{
              settings?.tokenSource === 'llm-env'
                ? settings?.credentialPath
                : settings?.tokenSource === 'env'
                  ? '环境变量'
                  : settings?.tokenSource === 'config'
                    ? 'config.json'
                    : '未配置'
            }}</code>
          </p>
        </section>

        <section class="sp-section">
          <h3>体验额度</h3>
          <div class="sp-usage">
            <span>已用 {{ formatTokens(usage?.total) }} / {{ formatTokens(settings?.trialQuotaTokens) }}</span>
            <span>剩余 {{ formatTokens(usage?.remaining) }}</span>
            <span v-if="usage?.ledger">{{ usage.ledger.calls }} 回合</span>
          </div>
          <label class="sp-inline">
            额度（tokens）
            <input v-model.number="form.trialQuotaTokens" type="number" min="10000" max="50000000" step="10000" />
          </label>
          <button class="mini" @click="emit('reset-usage')">重置本机计量</button>
        </section>

        <section class="sp-section">
          <h3>索引目录</h3>
          <textarea v-model="form.indexRootsText" rows="3" placeholder="一行一个目录；/index 不带参数时用第一个" />
        </section>

        <section class="sp-section">
          <h3>空间</h3>
          <p v-if="workspace" class="sp-note">
            <strong>{{ workspace.name }}</strong><br />
            <code>{{ workspace.spaceRoot }}</code>
          </p>
          <p v-else class="sp-note">还没有选择空间（重启后会进入引导）。</p>
        </section>

        <section class="sp-section sp-paths">
          <h3>本机路径</h3>
          <p><span>产物</span><code>{{ settings?.artifactsDir }}</code></p>
          <p><span>配置</span><code>{{ settings?.configPath }}</code></p>
          <p><span>索引</span><code>{{ settings?.indexPath }}</code></p>
        </section>
      </div>
      <footer class="sp-foot">
        <button class="primary" :disabled="saving" @click="emit('save')">
          {{ saving ? '保存中…' : '保存' }}
        </button>
        <span class="sp-note">{{ msg }}</span>
      </footer>
    </aside>
  </div>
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
button.primary {
  border: 1px solid var(--brand);
  background: var(--brand);
  color: #fff;
  border-radius: 6px;
  padding: 6px 12px;
  font-size: 12.5px;
  cursor: pointer;
}
button.primary:hover { background: #ea6a0c; }
button.primary:disabled { opacity: 0.5; cursor: not-allowed; }
.settings-overlay {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: flex;
  justify-content: flex-end;
  background: rgba(17, 24, 39, 0.28)
}
.settings-panel {
  width: 420px;
  max-width: 92vw;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: #fff;
  border-left: 1px solid rgba(0, 0, 0, 0.08);
  box-shadow: -8px 0 24px rgba(0, 0, 0, 0.08)
}
.sp-head {
  flex: 0 0 46px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 16px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.08)
}
.sp-head h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 700
}
.sp-body {
  flex: 1;
  overflow: auto;
  padding: 12px 16px
}
.sp-section {
  padding: 12px 0;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06)
}
.sp-section h3 {
  margin: 0 0 8px;
  font-size: 12px;
  font-weight: 600;
  color: #374151
}
.sp-radio {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  margin: 4px 0;
  cursor: pointer
}
.sp-note {
  margin: 4px 0;
  font-size: 11px;
  line-height: 1.6;
  color: #9ca3af
}
.sp-note code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  color: #374151;
  word-break: break-all
}
.sp-paths code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  color: #374151;
  word-break: break-all
}
.sp-warn code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  color: #374151;
  word-break: break-all
}
.sp-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 8px 0 4px
}
.sp-form label {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;
  color: #6b7280
}
.sp-inline {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;
  color: #6b7280
}
.sp-inline {
  flex-direction: row;
  align-items: center;
  gap: 8px
}
.sp-form input {
  padding: 6px 8px;
  font: inherit;
  font-size: 12px;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 6px;
  outline: none;
  background: #fff
}
.sp-inline input {
  padding: 6px 8px;
  font: inherit;
  font-size: 12px;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 6px;
  outline: none;
  background: #fff
}
.sp-section textarea {
  padding: 6px 8px;
  font: inherit;
  font-size: 12px;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 6px;
  outline: none;
  background: #fff
}
.sp-form input:focus {
  border-color: #f97316
}
.sp-inline input:focus {
  border-color: #f97316
}
.sp-section textarea:focus {
  border-color: #f97316
}
.sp-inline input {
  width: 120px
}
.sp-section textarea {
  width: 100%;
  resize: vertical;
  line-height: 1.6
}
.sp-warn {
  margin: 0;
  font-size: 10.5px;
  line-height: 1.6;
  color: #b45309
}
.sp-usage {
  display: flex;
  gap: 12px;
  margin-bottom: 8px;
  font-size: 11.5px;
  color: #374151
}
.sp-paths p {
  display: flex;
  gap: 8px;
  margin: 4px 0;
  font-size: 10.5px;
  color: #9ca3af
}
.sp-paths p span {
  flex-shrink: 0;
  width: 28px
}
.sp-foot {
  flex: 0 0 54px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 16px;
  border-top: 1px solid rgba(0, 0, 0, 0.08);
  background: #fafafa
}
</style>
