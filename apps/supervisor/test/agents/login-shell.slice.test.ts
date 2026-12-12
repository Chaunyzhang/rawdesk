import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loginShellEnvironment } from '../../src/login-shell.js';

it.skipIf(process.platform === 'win32')('reads a fresh login PATH, ignores shell banners and falls back if startup fails', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rawdesk-shell-'));
  const shell = join(home, 'shell');
  const inherited = { SHELL: shell, HOME: home, PATH: '/usr/bin' };
  try {
    for (const bin of ['/first bin', '/second']) {
      writeFileSync(shell, `#!/bin/sh
[ "$1" = '-ilc' ] || exit 1
echo welcome
export PATH='${bin}:/usr/bin' CODEX_HOME='/fixture' UNRELATED_SECRET=ignore
eval "$2"
`, { mode: 0o700 });
      expect(await loginShellEnvironment(inherited)).toEqual({ ...inherited, PATH: bin + ':/usr/bin', CODEX_HOME: '/fixture' });
    }
    writeFileSync(shell, '#!/bin/sh\nexit 1\n');
    expect(await loginShellEnvironment(inherited)).toEqual(inherited);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
