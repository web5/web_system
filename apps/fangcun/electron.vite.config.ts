import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import vue from '@vitejs/plugin-vue';
import type { Plugin } from 'vite';

/**
 * electron-vite 配置 —— 一次配置三段构建（main / preload / renderer）。
 *
 * 🔴 本文件在【纯 Node 环境】执行，不是 Electron 运行时，绝不能 import 'electron'。
 *
 * 🔴 工作区内的纯 TS 包（@fangcun/collab、@fangcun/core）必须 exclude 出「外部化」：
 *    它们的 package.json main 指向 src/index.ts（未预编译），一旦被当成 external，
 *    Electron 主进程 require 该 TS 入口会抛 ERR_UNKNOWN_FILE_EXTENSION。
 *    exclude 后由 rollup 把源码直接打进 main bundle。
 */

/**
 * F2 · CSP 收敛（07 §4 验收判据：无 unsafe-eval、connect-src 白名单、DevTools 无 CSP 报错）。
 *
 * 为什么用 meta 注入而不是主进程 onHeadersReceived：打包后页面是 `file://`，
 * 这个协议不走 HTTP 响应头，`onHeadersReceived` 对文档根本不触发 —— 只有 meta 两种模式都生效。
 *
 * 开发期必须放开的两处，都是 Vite 的硬需求，不是偷懒：
 *   - connect-src 要放 ws:// localhost（HMR 走 WebSocket，http 的 'self' 不覆盖 ws: 协议）；
 *   - style-src 要 'unsafe-inline'（Vue SFC 开发期把样式动态插成 <style>；生产也保留，
 *     因为产物 CSS 之外还有运行时内联样式，属已知取舍，已在 07 §3.3 基线里写明）。
 * 🔴 script-src 两种模式都**不含** 'unsafe-inline' / 'unsafe-eval'。
 */
const DEV_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws://localhost:* ws://127.0.0.1:* http://localhost:* http://127.0.0.1:*",
  "media-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  // 🔴 不写 frame-ancestors：这条指令只能经 HTTP 响应头投递，写进 <meta> 会被浏览器
  //    忽略并打一条控制台警告（实测 2026-12-10）。桌面端起窗没有父框架，本条也不需要。
].join('; ');

const PROD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  // 🔴 不写 frame-ancestors：这条指令只能经 HTTP 响应头投递，写进 <meta> 会被浏览器
  //    忽略并打一条控制台警告（实测 2026-12-10）。桌面端起窗没有父框架，本条也不需要。
].join('; ');

function cspPlugin(): Plugin {
  return {
    name: 'scenario-desktop-csp',
    transformIndexHtml: {
      order: 'pre',
      handler(html, ctx) {
        const policy = ctx.server ? DEV_CSP : PROD_CSP;
        return {
          html,
          tags: [
            {
              tag: 'meta',
              attrs: { 'http-equiv': 'Content-Security-Policy', content: policy },
              injectTo: 'head-prepend',
            },
          ],
        };
      },
    },
  };
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ['@fangcun/collab', '@fangcun/core'] })],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') },
      },
    },
  },

  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        // 🔴 必须带 .ts 扩展名：漏了会导致产物名对不上 main 里的引用 → preload 静默不加载
        input: { index: resolve(__dirname, 'src/preload/index.ts') },
        // 🔴 强制 CJS + .cjs：沙箱化 preload（sandbox:true）只支持 CJS。
        //    type:module 下 electron-vite 默认把 preload 输出成 index.mjs，
        //    而 main 里写的是 ../preload/index.js → 产物名对不上，preload 静默不加载且零报错。
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },

  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [vue(), cspPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html') },
      },
    },
  },
});
