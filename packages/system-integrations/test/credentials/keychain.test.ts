import type { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { keychainService, macKeychain, noVault } from '../../src/credentials/keychain.js';

const key = 'ab'.repeat(32);

// A login keychain in memory, driven through the same /usr/bin/security calls.
function fakeSecurity(options: { failWrite?: boolean; failRead?: boolean } = {}) {
  const items = new Map<string, string>();
  const calls: { args: string[]; input?: string }[] = [];
  const run = ((file: string, args: string[], spawn: { input?: string }) => {
    expect(file).toBe('/usr/bin/security');
    calls.push({ args, ...(spawn.input !== undefined && { input: spawn.input }) });
    if (args[0] === '-i') {
      const match = /^add-generic-password -U -s "RawDesk credential" -a ([0-9a-f]{64}) -w ([0-9a-f]*)\n$/.exec(spawn.input ?? '');
      if (match && !options.failWrite) items.set(match[1]!, match[2]!);
      return { status: 0 };
    }
    const account = args[args.indexOf('-a') + 1]!;
    expect(args.slice(0, 3)).toEqual([args[0], '-s', keychainService]);
    if (args[0] === 'find-generic-password') {
      if (options.failRead) return { status: 1, stdout: '' };
      return items.has(account) ? { status: 0, stdout: items.get(account) + '\n' } : { status: 44, stdout: '' };
    }
    if (args[0] === 'delete-generic-password') return { status: items.delete(account) ? 0 : 44 };
    throw Error('unexpected security call ' + args[0]);
  }) as unknown as typeof spawnSync;
  return { run, items, calls };
}

it('stores any text as hex on standard input, never in arguments, and reads it back intact', () => {
  const security = fakeSecurity();
  const vault = macKeychain(security.run);
  expect(vault.read(key)).toBeUndefined();
  const secret = 'sk-测试 "quoted"\n-w second line';
  vault.write(key, secret);
  expect(vault.read(key)).toBe(secret);
  expect(security.items.get(key)).toBe(Buffer.from(secret).toString('hex'));
  for (const call of security.calls) expect(call.args.join(' ')).not.toContain('sk-');
  vault.write(key, 'replaced');
  expect(vault.read(key)).toBe('replaced');
  vault.remove(key);
  expect(vault.read(key)).toBeUndefined();
  vault.remove(key);
});

it('reports a keychain that did not keep the value, and rejects keys that are not digests', () => {
  expect(() => macKeychain(fakeSecurity({ failWrite: true }).run).write(key, 'value'))
    .toThrow(expect.objectContaining({ code: 'EXTERNAL_UNAVAILABLE', location: 'credential.keychain' }));
  expect(() => macKeychain(fakeSecurity({ failRead: true }).run).read(key)).toThrow(expect.objectContaining({ code: 'EXTERNAL_UNAVAILABLE' }));
  const security = fakeSecurity();
  const vault = macKeychain(security.run);
  expect(() => vault.write(key, '')).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'credential.value' }));
  for (const bad of ['x" -w y', 'AB'.repeat(32), 'ab']) expect(() => vault.read(bad)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  expect(security.calls).toEqual([]);
  expect(noVault.read(key)).toBeUndefined();
  expect(() => noVault.write(key, 'value')).toThrow(expect.objectContaining({ code: 'PROTOCOL_UNSUPPORTED' }));
});
