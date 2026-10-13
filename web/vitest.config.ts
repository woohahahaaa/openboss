import path from 'node:path';
import { defineConfig } from 'vitest/config';

// 纯逻辑单测（node 环境，无 DOM、无浏览器插件）：只覆盖画布侧适配层的
// 结构判定与渲染契约（node-ui.ts）。别名与 vite.config.ts 保持一致，
// 被导入模块内部的 @/… 引用才能解析。
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
