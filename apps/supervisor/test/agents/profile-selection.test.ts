import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { officialPeerHost, peerScriptInterpreter } from '../../src/peer-host.js';
import { driverDeclaration } from '../../src/driver-declaration.js';
import { originalRound } from '../stage-3/task-17/fixture.js';
import { withRoot } from '../stage-3/task-6/fixture.js';

it('selects the configured account and pins Node according to the installed driver declaration', () => withRoot(async root => {
  const { context: { account }, link } = originalRound();
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'driver-host.js'), "const declared = process.argv[3] === 'fixture'; process.stdout.write(JSON.stringify({sharedHost:true,scriptEntryWithNode:declared}));");
  const config = { driverId: 'fixture', executable: 'driver.mjs', configDir: 'legacy', accountRef: account.accountRef, driverVersion: 'fixture-1', windows: [], estimatedMicros: 1 };
  await writeFile(join(root, 'execution.json'), JSON.stringify({ accounts: { legacy: config } }));
  const host = officialPeerHost(root, link.execution, root, root);
  try {
    const registration = { ...account.registration, authMode: 'subscription' as const, driverId: 'fixture', configRef: 'legacy' };
    expect(await host.describe({ ...account, registration })).toMatchObject({ driverVersion: 'fixture-1' });
    await expect(host.describe({ ...account, registration: { ...registration, driverId: 'claude' } })).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });
    const declaration = await driverDeclaration(root, 'fixture');
    expect(peerScriptInterpreter('driver.mjs', { command: 'node', args: ['driver.mjs'] }, declaration)).toBe(process.execPath);
    for (const [script, args] of [['driver.mjs', ['another.mjs']], ['-flag.js', ['-flag.js']], ['native.exe', ['native.exe']]] as const)
      expect(() => peerScriptInterpreter(script, { command: 'node', args }, declaration)).toThrow();
    expect(() => peerScriptInterpreter('driver.mjs', { command: 'node', args: ['driver.mjs'] }, {})).toThrow();
  } finally { host.detach(); }
}));
