import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, type UserConfig } from 'electron-vite';

const desktop = import.meta.dirname;
const rendererRoot = join(desktop, 'target/renderer-entry');

function ensureTokens(): void {
  const generatedDir = join(desktop, 'src/ui/shared/ui/generated');
  const outputs = ['tokens.light.css', 'tokens.dark.css', 'tokens.accent.css'].map((f) => join(generatedDir, f));
  const tokensDir = join(desktop, 'tokens');
  const inputs = [
    join(desktop, 'style-dictionary.config.mjs'),
    ...(existsSync(tokensDir) ? readdirSync(tokensDir).filter((f) => f.endsWith('.json')).map((f) => join(tokensDir, f)) : []),
  ];
  const stale =
    outputs.some((file) => !existsSync(file)) ||
    Math.max(...inputs.map((file) => statSync(file).mtimeMs)) > Math.min(...outputs.map((file) => statSync(file).mtimeMs));
  if (stale) {
    execFileSync(process.execPath, [join(desktop, 'style-dictionary.config.mjs')], { cwd: desktop, stdio: 'inherit' });
  }
}

// The renderer wiring entry exports the React App. Vite owns the HTML and asset paths.
export default defineConfig((): UserConfig => {
  ensureTokens();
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
    define: { __RAWDESK_BROWSER_PREVIEW__: 'false' },
    plugins: [{
      name: 'rawdesk-no-preview-runtime',
      generateBundle(_, bundle) {
        // Check emitted code, not the import graph. Type exports and unused
        // re-exports through the public desk API do not cost the desktop a byte.
        const previewOnly = /\/src\/ui\/(?:features\/desk\/(?:fixtures|live|filler)|app\/(?:App|Gallery|preview)|shared\/api\/preview|extensions\/[^/]+\/root\/ProCase)\.tsx?$/;
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk') continue;
          for (const [id, info] of Object.entries(chunk.modules)) {
            if (info.renderedLength && previewOnly.test(id.replaceAll('\\', '/')))
              this.error(`Browser preview code in ${chunk.fileName}: ${id}`);
          }
        }
      },
    }],
      build: {
        outDir: join(desktop, 'target/desktop/renderer'),
        rollupOptions: { input: join(rendererRoot, 'index.html') },
      },
    },
  };
});
