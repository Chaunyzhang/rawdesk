import { relative } from 'node:path';
import { startVitest } from 'vitest/node';
import { activeProjects, buildTypeScript, cargo, root, run } from './build.mjs';

const projects = activeProjects();
buildTypeScript(projects);
run('pnpm', ['exec', 'depcruise', '--config', '.dependency-cruiser.mjs', '.']);
run(process.execPath, ['--test', 'scripts/dependency-boundaries.test.mjs']);
const include = projects.map(dir => relative(root, dir) + '/test/**/*.{test,spec}.{ts,tsx}');
const vitest = await startVitest('test', [], { root, include, run: true, watch: false });
await vitest.close();
if (!process.exitCode) cargo('test');
