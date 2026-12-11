import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cruise } from 'dependency-cruiser';
import config from '../.dependency-cruiser.mjs';

const { test } = process.env.VITEST ? await import('vitest') : await import('node:test');

test('rejects imports that cross the desktop dependency boundaries', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'rawdesk-dependencies-'));
  try {
    const files = {
      'apps/desktop/src/ui/view.ts': "export type { Renderer } from '../renderer/view.js';",
      'apps/desktop/src/renderer/view.ts': "import '../ui/view.js'; export type Renderer = object;",
      'apps/desktop/src/main.ts': [
        "import '@rawdesk/contracts/src/private';",
        "import '../../../packages/contracts/target/src/base.js';",
      ].join('\n'),
      'packages/contracts/target/src/base.js': 'export {};',
      'packages/engine-test/index.ts': "export * from '../../apps/desktop/src/main.js';",
    };
    for (const [file, source] of Object.entries(files)) {
      const path = join(baseDir, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, source);
    }

    const { output, exitCode } = await cruise(['.'], {
      ...config.options, baseDir: realpathSync(baseDir), validate: true, ruleSet: config, outputType: 'err',
    });
    assert.equal(exitCode, 5, output);
    for (const rule of [
      'desktop-is-not-a-workspace-dependency',
      'desktop-renderer-does-not-import-ui',
      'desktop-stays-within-its-directory-for-file-imports',
      'desktop-ui-does-not-import-renderer',
      'desktop-uses-public-workspace-interfaces',
    ]) {
      assert.ok(output.includes(rule), output);
    }
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});
