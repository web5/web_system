import { defineConfig } from 'vitest/config';

/**
 * 契约测试运行器：范围 = 纯函数内核（collab-core）+ 场景包/工具注册表（scenario-core）+ 本应用 src。
 * 主进程桥接维的字节流测试用内存帧喂入，确定性。
 */
const nodeMajor = Number(process.versions.node.split('.')[0] ?? 0);

export default defineConfig({
  test: {
    environment: 'node',
    // CI 用 Node 20（无 node:sqlite）；本地 Node 22+ 才跑 DB 相关测试
    exclude:
      nodeMajor < 22
        ? [
          '**/memory.test.ts',
          // 以下测试都 import node:sqlite（Node 22+ 才有），CI 是 Node 20 → 本地跑，CI 跳
          '**/indexer/indexer.test.ts',
          '**/indexer/watcher.test.ts',
          '**/indexer/schema.test.ts',
          '**/indexer/retrieval.test.ts',
          '**/indexer/context.test.ts',
          '**/indexer/eval/eval.test.ts',
          '**/indexer/eval/ablation.test.ts',
          '**/score/score.test.ts',
          '**/tools/openAiTools.test.ts',
        ]
        : [],
    include: [
      'src/**/*.test.ts',
      '../../packages/collab-core/src/**/*.test.ts',
      '../../packages/scenario-core/src/**/*.test.ts',
    ],
  },
});
