<script setup lang="ts">
/** 登录/注册弹窗（从 App.vue 拆出）。凭据与提交逻辑在 App，组件只画表单。 */
defineProps<{
  mode: 'login' | 'register';
  username: string;
  pass: string;
  busy: boolean;
  error: string | null;
}>();

const emit = defineEmits<{
  (e: 'update:username', v: string): void;
  (e: 'update:pass', v: string): void;
  (e: 'submit'): void;
  (e: 'wechat'): void;
  (e: 'close'): void;
}>();
</script>

<template>
  <div class="login-overlay" data-action="login-dialog" @click.self="emit('close')">
    <form class="login-card" @submit.prevent="emit('submit')">
      <h2>{{ mode === 'login' ? '登录' : '注册账号' }}</h2>
      <p class="login-note">
        {{
          mode === 'login'
            ? '微信登录或使用方寸账号登录；登录状态加密保存在本机。'
            : '首次使用：设置用户名与密码（密码至少 6 位）。'
        }}
      </p>
      <button type="button" class="primary wechat-login" data-action="login-wechat" :disabled="busy" @click="emit('wechat')">
        {{ busy ? '等待微信登录…' : '微信登录 / 扫码' }}
      </button>
      <p class="login-tip">首次微信登录自动创建账号；电脑已登录微信时可一键确认</p>
      <div class="login-or"><span>或使用账号密码</span></div>
      <label class="login-field">
        <span>用户名</span>
        <input
          :value="username"
          autocomplete="username"
          maxlength="32"
          placeholder="2–32 个字符"
          @input="emit('update:username', ($event.target as HTMLInputElement).value)"
        />
      </label>
      <label class="login-field">
        <span>密码</span>
        <input
          :value="pass"
          type="password"
          :autocomplete="mode === 'login' ? 'current-password' : 'new-password'"
          maxlength="200"
          placeholder="至少 6 位"
          @input="emit('update:pass', ($event.target as HTMLInputElement).value)"
        />
      </label>
      <p v-if="error" class="login-error">{{ error }}</p>
      <div class="login-actions">
        <button type="button" class="ghost" @click="emit('close')">取消</button>
        <button type="submit" class="primary" :disabled="busy">
          {{ busy ? '处理中…' : mode === 'login' ? '登录' : '注册并登录' }}
        </button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.mini { flex-shrink: 0; height: 22px; padding: 0 7px; font-size: 10.5px; border-radius: 4px; border: 1px solid rgba(249, 115, 22, 0.35); background: #fff; color: var(--brand); cursor: pointer; white-space: nowrap; }
button.primary { border: 1px solid var(--brand); background: var(--brand); color: #fff; border-radius: 6px; padding: 6px 12px; font-size: 12.5px; cursor: pointer; }
button.primary:hover { background: #ea6a0c; }
button.primary:disabled { opacity: 0.5; cursor: not-allowed; }
button.ghost { border: 1px solid rgba(0, 0, 0, 0.12); background: #fff; color: #374151; border-radius: 6px; padding: 6px 12px; font-size: 12.5px; cursor: pointer; }
button.ghost:hover { background: #f9fafb; }
</style>
