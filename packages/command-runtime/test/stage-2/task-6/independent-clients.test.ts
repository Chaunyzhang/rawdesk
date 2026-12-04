import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);
const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

it('compiles an independent TypeScript host and query consumer through the public package exports', async () => {
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  await run(process.execPath, [tsc, '--noEmit', '--strict', '--skipLibCheck', '--exactOptionalPropertyTypes',
    '--module', 'NodeNext', '--target', 'ES2024', here('./consumer.mts')]);
}, 90_000);

it('resolves the four shared frame checks from the driver-host dependencies and the existing runtime entry', () => {
  const fromHost = createRequire(here('../../../../../apps/driver-host/package.json'));
  const fromEngine = createRequire(here('../../../../../apps/engine/package.json'));
  const host: typeof import('@rawdesk/contracts/harness') = fromHost('@rawdesk/contracts/harness');
  const engine: typeof import('@rawdesk/command-runtime/harness-ports') = fromEngine('@rawdesk/command-runtime/harness-ports');
  for (const name of ['checkExecutionFrame', 'checkOpenRound', 'openRoundDigest', 'executionDigest'] as const) {
    expect(typeof host[name]).toBe('function');
    expect(engine[name]).toBe(host[name]);
  }
});

it('compiles and tests an external Rust host and query consumer with the legacy type names', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rawdesk-harness-consumer-'));
  try {
    const contracts = here('../../../../contracts/generated/rust');
    const source = here('../../../../contracts/test/stage-2/task-6/consumer.rs');
    const manifest = join(directory, 'Cargo.toml');
    await copyFile(join(contracts, 'Cargo.lock'), join(directory, 'Cargo.lock'));
    await writeFile(manifest, [
      '[package]', 'name = "task6-consumer"', 'version = "0.1.0"', 'edition = "2021"',
      '[lib]', 'path = ' + JSON.stringify(source),
      '[dependencies]', 'rawdesk-contracts = { path = ' + JSON.stringify(contracts) + ' }',
    ].join('\n'));
    await run('cargo', ['test', '--lib', '--manifest-path', manifest], { cwd: directory });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 90_000);
