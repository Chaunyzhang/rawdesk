import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { agyAccountStatus } from '../../../src/account-probe.js';

const sample = fileURLToPath(new URL('../../../../../fixtures/provider-streams/agy/quota-1.5.27.json', import.meta.url));

// Answers usage like agy 1.5.27: --app-data-dir is an undefined flag there, and a bare `usage --json` prints the snapshot.
const fakeAgy = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync('probe.log', JSON.stringify({ args, home: process.env.HOME }) + '\\n');
if (args.includes('--app-data-dir')) { console.error('Error: flags provided but not defined: -app-data-dir'); process.exit(2); }
if (JSON.stringify(args) !== '["usage","--json"]') process.exit(3);
process.stdout.write(readFileSync(${JSON.stringify(sample)}));
`;

it.skipIf(process.platform === 'win32')('reads 1.5.27 quota with usage --json alone, under the private HOME', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rd-agy-quota-')));
  try {
    const executable = join(root, 'agy');
    writeFileSync(executable, fakeAgy);
    chmodSync(executable, 0o755);
    const configDir = join(root, 'agy-data');
    mkdirSync(configDir);
    const config = { executable, configDir, accountRef: 'account' };
    const probes = () => readFileSync(join(root, 'probe.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

    const status = await agyAccountStatus(config, root, '1.5.27', root);
    expect(status).toMatchObject({ boundUsage: true, authenticated: true, state: { accountRef: 'account', state: 'available',
      windows: [{ accountRef: 'account', windowId: JSON.stringify(['Gemini Models', 'gemini-weekly', 'weekly']), usedBps: 125,
        basis: { kind: 'reported' } }] } });
    expect(probes()).toEqual([{ args: ['usage', '--json'], home: join(root, 'agent-homes', 'agy') }]);

    // Measured 1.5.22 still gets the data directory; this 1.5.27 executable refuses it and the probe reads nothing.
    expect(await agyAccountStatus(config, root, '1.5.22', root)).toBeUndefined();
    expect(probes()[1]).toEqual({ args: ['usage', '--json', '--app-data-dir', join('..', '..', '..', 'agy-data')],
      home: join(root, 'agent-homes', 'agy') });
    await expect(agyAccountStatus(config, root, '1.5.28', root)).rejects.toThrow('No zero-turn usage probe evidence');
    expect(probes()).toHaveLength(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
