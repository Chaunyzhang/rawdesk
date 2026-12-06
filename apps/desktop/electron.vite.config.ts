import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, type UserConfig } from 'electron-vite';

const desktop = import.meta.dirname;
const rendererRoot = join(desktop, 'target/renderer-entry');

// The renderer wiring entry exports the React App. Vite owns the HTML and asset paths.
export default defineConfig((): UserConfig => {
  mkdirSync(rendererRoot, { recursive: true });
  // 默认挂新界面（src/ui，老板 2026-12-04 定接真引擎）；RAWDESK_UI=old 还能打开旧界面对照。
  const entry = process.env['RAWDESK_UI'] === 'old'
    ? `import { createElement } from 'react';
  import { createRoot } from 'react-dom/client';
  import App from '../../src/renderer/App.tsx';
  createRoot(document.getElementById('root')).render(createElement(App));`
    : `import { mount } from '../../src/ui/app/mount.tsx';
  mount(document.getElementById('root'));`;
  writeFileSync(join(rendererRoot, 'index.html'), `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>RawDesk</title></head>
<body><div id="root"></div><script type="module">
  ${entry}
</script></body></html>
`);

  return {
    main: {
      build: {
        outDir: 'target/desktop/main', externalizeDeps: false,
        lib: { entry: join(desktop, 'src/main.ts'), formats: ['cjs'] },
        rollupOptions: { output: { entryFileNames: 'main.cjs' } },
      },
    },
    preload: {
      build: {
        outDir: 'target/desktop/preload', externalizeDeps: false,
        lib: { entry: join(desktop, 'src/preload.ts'), formats: ['cjs'] },
        rollupOptions: { output: { entryFileNames: 'preload.cjs' } },
      },
    },
    renderer: {
      root: rendererRoot,
      build: {
        outDir: join(desktop, 'target/desktop/renderer'),
        rollupOptions: { input: join(rendererRoot, 'index.html') },
      },
    },
  };
});
