import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';
import { versionDirectory } from '../../src/runtime/launcher.js';
import { cachedProgram } from '../stage-3/slice-7/approval-programs.js';

const repo = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));

function installLauncher(root: string, fixture: 'rawdesk-launcher' | 'rawdesk-launcher-cold-start' = 'rawdesk-launcher') {
  const launcher = join(root, 'bin/rawdesk-launcher');
  mkdirSync(dirname(launcher), { recursive: true });
  copyFileSync(cachedProgram(repo, fixture), launcher);
  return launcher;
}

it.skipIf(process.platform !== 'darwin')('KeepAlive cold restart executes the last journaled healthy supervisor', () => {
  const temp = mkdtempSync(join(tmpdir(), 'cold-start-'));
  const root = join(temp, 'sample');
  const marker = join(root, 'started');
  const candidate = { buildId: 'candidate', artifactDigest: 'c'.repeat(64) };
  const healthy = { buildId: 'old "healthy"', artifactDigest: 'a'.repeat(64) };
  try {
    const launcher = installLauncher(root);
    for (const build of [candidate, healthy]) {
      const version = join(root, versionDirectory(build));
      mkdirSync(join(version, 'runtime/bin'), { recursive: true });
      symlinkSync(process.execPath, join(version, 'runtime/bin/node'));
      mkdirSync(join(version, 'bin'));
      writeFileSync(join(version, 'bin/supervisor.js'), `
        const fs = require('node:fs');
        fs.fstatSync(Number(process.env.RAWDESK_SUPERVISOR_LOCK_FD));
        fs.appendFileSync(process.argv[3], JSON.stringify([process.cwd(), process.argv[2]]) + '\\n');
        process.exit(${build === candidate ? 42 : 0});
      `);
    }
    symlinkSync(versionDirectory(candidate), join(root, 'current'));
    writeFileSync(join(root, 'supervisor-updates.json'), JSON.stringify({
      updates: [{ candidate: healthy, healthy: candidate }, { candidate, healthy }], commands: [],
    }));
    const start = () => spawnSync(launcher, ['--instance=sample', 'supervisor', marker],
      { env: testEnvironment(), encoding: 'utf8' });
    const failed = start();
    expect(failed.status, failed.stderr).toBe(42);
    // Same invocation launchd repeats for its KeepAlive service.
    const recovered = start();
    expect(recovered.status, recovered.stderr).toBe(0);
    const starts = readFileSync(marker, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    for (const [index, build] of [candidate, healthy].entries()) {
      expect(starts[index][0]).toMatch('sample/' + versionDirectory(build));
      expect(starts[index][1]).toBe('--instance=sample');
    }
    expect(starts).toHaveLength(2);
    // A durable healthy observation wins even if this launcher previously saw a failed trial.
    writeFileSync(join(root, 'supervisor-updates.json'), JSON.stringify({
      updates: [{ candidate: healthy, healthy: candidate }, { candidate, healthy, observation: { outcome: 'healthy' } }],
      commands: [],
    }));
    expect([start().status, start().status]).toEqual([42, 42]);
    expect(readlinkSync(join(root, 'current'))).toBe(versionDirectory(candidate));
  } finally { rmSync(temp, { recursive: true, force: true }); }
}, 15_000);

it.skipIf(process.platform !== 'darwin')('a passed cold trial stays passed across quick restarts', () => {
  const root = mkdtempSync(join(tmpdir(), 'passed-cold-start-'));
  const instance = '--instance=' + basename(root);
  const candidate = { buildId: 'next', artifactDigest: 'c'.repeat(64) };
  const healthy = { buildId: 'previous', artifactDigest: 'a'.repeat(64) };
  const journal = join(root, 'supervisor-updates.json');
  try {
    const launcher = installLauncher(root, 'rawdesk-launcher-cold-start');
    const runtime = (build: typeof candidate) => join(root, versionDirectory(build), 'runtime/bin/node');
    for (const build of [candidate, healthy]) mkdirSync(dirname(runtime(build)), { recursive: true });
    writeFileSync(runtime(healthy), '#!/bin/sh\nexit 43\n', { mode: 0o700 });
    // Run waitpid in the actual service PID. It detects both a live direct child
    // and an exited observer left for Node to reap.
    copyFileSync(cachedProgram(repo, 'cold-start-probe'), runtime(candidate));
    symlinkSync(versionDirectory(candidate), join(root, 'current'));
    const update = { candidate, healthy };
    writeFileSync(journal, JSON.stringify({ updates: [update], commands: [] }));
    const start = (...extra: string[]) => {
      // The launcher reads the journal through plutil and syncs trial markers on disk.
      const result = spawnSync(launcher, [instance, 'supervisor', ...extra],
        { env: testEnvironment(), timeout: 30_000, encoding: 'utf8' });
      expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    };
    const passed = (generation: number) => join(root, 'supervisor-cold-start', generation + '-' + candidate.artifactDigest + '.ok');
    start(passed(1));
    start();
    start();
    // Reinstalling the same bytes in another update must run a fresh trial.
    writeFileSync(journal, JSON.stringify({ updates: [update, update], commands: [] }));
    start(passed(2));
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60_000);
