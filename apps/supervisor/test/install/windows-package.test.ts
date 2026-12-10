import { createRequire } from 'node:module';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { expect, it } from 'vitest';
import { withRoot } from '../stage-3/task-6/fixture.js';

it.skipIf(process.platform === 'win32')('packs each Windows workspace library once, including a dependency shared by an app and a library', async () => {
  const { materializeLinks } = await import(new URL('../../../../scripts/package-target.mjs', import.meta.url).href);
  await withRoot(async root => {
    const app = join(root, 'apps/engine'), a = join(root, 'packages/a'), b = join(root, 'packages/domains/b');
    for (const [dir, name] of [[app, 'engine'], [a, 'a'], [b, 'b']] as const) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@rawdesk/' + name, main: 'index.js' }));
      await writeFile(join(dir, 'index.js'), 'module.exports = {}');
    }
    for (const [from, name, dest] of [[root, 'a', a], [root, 'b', b], [root, 'engine', app],
      [app, 'a', a], [app, 'b', b], [a, 'b', b]] as const) {
      const scope = join(from, 'node_modules/@rawdesk');
      await mkdir(scope, { recursive: true });
      await symlink(relative(scope, dest), join(scope, name));
    }
    const bin = join(root, 'node_modules/.bin');
    await mkdir(bin);
    await symlink(relative(bin, join(a, 'index.js')), join(bin, 'tool'));
    materializeLinks(root);
    const entries = await readdir(root, { withFileTypes: true, recursive: true });
    expect(entries.filter(entry => entry.isSymbolicLink())).toHaveLength(0);
    expect(entries.filter(entry => entry.name === 'package.json')).toHaveLength(3);
    const load = createRequire(join(app, 'index.js'));
    const fromA = createRequire(load.resolve('@rawdesk/a'));
    expect(dirname(load.resolve('@rawdesk/b'))).toBe(join(root, 'node_modules/@rawdesk/b'));
    expect(fromA('@rawdesk/b')).toBe(load('@rawdesk/b'));
  });
});
