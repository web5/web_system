import { defineConfig } from 'vitest/config';

/**
 * 契约测试运行器：范围 = 纯函数内核（collab-core）+ 场景包/工具注册表（scenario-core）+ 本应用 src。
 * 主进程桥接维的字节流测试用内存帧喂入，确定性。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'src/**/*.test.ts',
      '../../packages/collab-core/src/**/*.test.ts',
      '../../packages/scenario-core/src/**/*.test.ts',
    ],
  },
});
