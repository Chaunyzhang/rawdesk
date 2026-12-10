import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { cliVersionProbe } from '../../../src/host-capacity.js';

it.each(['.CMD', '.bat'])('probes a Windows %s shim safely and normalizes driver PATH', async suffix => {
  const dir = await mkdtemp(join(tmpdir(), 'rd & %TEMP%! '));
  try {
    const entry = join(dir, 'vendor' + suffix);
    const probe = cliVersionProbe(entry, 'win32', { Path: 'driver-tools' });
    expect(probe.program.toLowerCase()).toMatch(/(?:^|[\\/])cmd\.exe$/);
    expect(probe.args).toContain('/c');
    expect(probe.args.some(arg => arg.includes('%RAWDESK_VERSION_ENTRY%'))).toBe(true);
    expect(probe.args.some(arg => arg.includes(entry))).toBe(false);
    expect((probe.options as { windowsVerbatimArguments?: boolean }).windowsVerbatimArguments).toBe(true);
    expect(Object.keys(probe.options.env).filter(key => key.toUpperCase() === 'PATH')).toEqual(['PATH']);
    expect(probe.options.env).toMatchObject({ PATH: 'driver-tools', RAWDESK_VERSION_ENTRY: entry });
    if (process.platform === 'win32') {
      await writeFile(entry, '@if "%~1"=="--version" echo version 3.2.1\r\n');
      const { stdout } = await promisify(execFile)(probe.program, probe.args, probe.options);
      expect(stdout.trim()).toBe('version 3.2.1');
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
