import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Load the last integrated host implementation, including its checkpoint writer,
// declaration, and both delivery paths. Keep module resolution at the built paths.
const previous = '2fa6f7f92db340f2588b32f88807780ab908d9c5';
const modules = {
  'apps/driver-host': ['checkpoint', 'child-observations', 'claude-host', 'engine-link', 'installed-runtime',
    'session', 'vendor-adapter', 'vendor-session'],
  'packages/driver-claude': ['sdk', 'capabilities'],
  'packages/driver-codex': ['app-server', 'capabilities'],
  'packages/driver-agy': ['capabilities'],
};
export function installPreviousHost(directory: string) {
  const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
  const sources: Record<string, string> = {};
  for (const [pkg, names] of Object.entries(modules)) for (const name of names) {
    const file = pkg + '/src/' + name + '.ts';
    const source = execFileSync('git', ['show', previous + ':' + file], { cwd: checkout, encoding: 'utf8' });
    sources[join(checkout, pkg, 'target/src', name + '.js')] = ts.transpile(source, {
      module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023,
    });
  }
  const map = join(directory, 'previous-host.json');
  writeFileSync(map, JSON.stringify(sources));
  const host = join(directory, 'bin/driver-host.js');
  const entry = readFileSync(host, 'utf8');
  writeFileSync(host, `const files = require(${JSON.stringify(map)});
require('node:module').registerHooks({ load(url, context, next) {
  const source = url.startsWith('file:') && files[require('node:url').fileURLToPath(url)];
  return source ? { format: 'module', source, shortCircuit: true } : next(url, context);
} });\n`);
  appendFileSync(host, entry);
}
