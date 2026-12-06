import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { cliVersionProbe } from '../../../src/host-capacity.js';

it.each(['.CMD', '.bat'])('probes a Windows %s shim with its exact path and a single driver PATH', async suffix => {
  const dir = await mkdtemp(join(tmpdir(), 'rd & %TEMP%! '));
  try {
    const entry = join(dir, 'vendor' + suffix);
    const probe = cliVersionProbe(entry, 'win32', { Path: 'driver-tools' });
    expect(probe.args).toEqual(['/d', '/v:off', '/s', '/c', '""%RAWDESK_VERSION_ENTRY%" --version"']);
    expect(Object.keys(probe.options.env).filter(key => key.toUpperCase() === 'PATH')).toEqual(['PATH']);
    expect(probe.options.env).toMatchObject({ PATH: 'driver-tools', RAWDESK_VERSION_ENTRY: entry });
    if (process.platform === 'win32') {
      await writeFile(entry, '@if "%~1"=="--version" echo version 3.2.1\r\n');
      const { stdout } = await promisify(execFile)(probe.program, probe.args, probe.options);
      expect(stdout.trim()).toBe('version 3.2.1');
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('executes native programs directly', () => {
  for (const platform of ['linux', 'win32'] as const) {
    const probe = cliVersionProbe(process.execPath, platform);
    expect([probe.program, probe.args]).toEqual([process.execPath, ['--version']]);
  }
});
