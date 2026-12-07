import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

const bundle = fileURLToPath(new URL('../../../../apps/supervisor/target/test/stage-3/task-6/updater/build/debug/RawDeskUpdaterPackageTests.xctest', import.meta.url));

export function testUpdater(name: string, env = process.env, timeout = 4_000) {
  const result = spawnSync('/usr/bin/xcrun', ['xctest', '-XCTest', 'RawDeskUpdaterTests.ArtifactDigestTests/' + name, bundle],
    { env, encoding: 'utf8', timeout });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  expect(result.status, output).toBe(0);
  expect(output).toContain('Executed 1 test, with 0 failures');
  expect(output).toMatch(/Test Case .* passed/);
}
