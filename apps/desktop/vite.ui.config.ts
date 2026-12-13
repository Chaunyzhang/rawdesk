// 新界面在浏览器里的预览构建：检查套件（截图、结构、性能、包体）跑在它上面。
// 预览入口装上模拟的 preload 接口；Electron 里的正式入口以后由 electron.vite.config.ts 切到 src/ui/app/mount.tsx。
import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const desktop = import.meta.dirname;

// manifest 供 bundle-budget 计算首屏体积；hidden sourcemap 只用来列出每个块里的库，不会被页面引用
export default defineConfig({
  root: join(desktop, 'src/ui'),
  define: { __RAWDESK_BROWSER_PREVIEW__: 'true' },
  base: './',
  plugins: [react()],
  build: {
    outDir: join(desktop, 'target/ui-preview'),
    emptyOutDir: true,
    manifest: true,
    sourcemap: 'hidden',
  },
});
