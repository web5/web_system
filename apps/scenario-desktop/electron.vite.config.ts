import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import vue from '@vitejs/plugin-vue';

/**
 * electron-vite 配置 —— 一次配置三段构建（main / preload / renderer）。
 *
 * 🔴 本文件在【纯 Node 环境】执行，不是 Electron 运行时，绝不能 import 'electron'。
 *
 * 🔴 工作区内的纯 TS 包（@collab/core、@scenario/core）必须 exclude 出「外部化」：
 *    它们的 package.json main 指向 src/index.ts（未预编译），一旦被当成 external，
 *    Electron 主进程 require 该 TS 入口会抛 ERR_UNKNOWN_FILE_EXTENSION。
 *    exclude 后由 rollup 把源码直接打进 main bundle。
 */
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ['@collab/core', '@scenario/core'] })],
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
    plugins: [vue()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html') },
      },
    },
  },
});
