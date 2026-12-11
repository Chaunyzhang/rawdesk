import type { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { keychainService, macKeychain, noVault } from '../../src/credentials/keychain.js';

const key = 'ab'.repeat(32);

// A login keychain in memory, driven through the same /usr/bin/security calls. A locked keychain or a system dialog
// keeps the real program waiting: `hung` returns what spawnSync gives when its timeout kills the program, and with no
// timeout set there is nothing to return, as the caller would wait forever.
function fakeSecurity(options: { failWrite?: boolean; failRead?: boolean; hung?: boolean } = {}) {
  const items = new Map<string, string>();
  const calls: { args: string[]; input?: string }[] = [];
  const run = ((file: string, args: string[], spawn: { input?: string; timeout?: number; killSignal?: string }) => {
    expect(file).toBe('/usr/bin/security');
    calls.push({ args, ...(spawn.input !== undefined && { input: spawn.input }) });
    if (options.hung) {
      if (!spawn.timeout) throw Error('security waits for the keychain and the caller never returns');
      return { status: null, signal: spawn.killSignal, stdout: '', error: Object.assign(Error('spawnSync /usr/bin/security ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
    }
    if (args[0] === '-i') {
      const match = /^add-generic-password -U -s "RawDesk credential" -a ([0-9a-f]{64}) -w (\d+:[0-9a-f]*)\n$/.exec(spawn.input ?? '');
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
  const vault = macKeychain({ run: security.run });
  expect(vault.read(key, 1)).toBeUndefined();
  const secret = 'sk-测试 "quoted"\n-w second line';
  vault.write(key, 1, secret);
  expect(vault.read(key, 1)).toBe(secret);
  expect(security.items.get(key)).toBe('1:' + Buffer.from(secret).toString('hex'));
  for (const call of security.calls) expect(call.args.join(' ')).not.toContain('sk-');
  vault.write(key, 2, 'replaced');
  expect(vault.read(key, 2)).toBe('replaced');
  vault.remove(key, 3);
  expect(vault.read(key, 2)).toBeUndefined();
  vault.remove(key, 3);
});

it('reports a keychain that did not keep the value, and rejects keys that are not digests', () => {
  expect(() => macKeychain({ run: fakeSecurity({ failWrite: true }).run }).write(key, 1, 'value'))
    .toThrow(expect.objectContaining({ code: 'EXTERNAL_UNAVAILABLE', location: 'credential.keychain' }));
  expect(() => macKeychain({ run: fakeSecurity({ failRead: true }).run }).read(key, 1)).toThrow(expect.objectContaining({ code: 'EXTERNAL_UNAVAILABLE' }));
  const security = fakeSecurity();
  const vault = macKeychain({ run: security.run });
  expect(() => vault.write(key, 1, '')).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'credential.value' }));
  for (const bad of ['x" -w y', 'AB'.repeat(32), 'ab']) expect(() => vault.read(bad, 1)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  expect(security.calls).toEqual([]);
  expect(noVault.read(key, 1)).toBeUndefined();
  expect(() => noVault.write(key, 1, 'value')).toThrow(expect.objectContaining({ code: 'PROTOCOL_UNSUPPORTED' }));
});

it('gives up on a keychain that does not answer within the time limit and reports it unavailable', () => {
  const vault = macKeychain({ run: fakeSecurity({ hung: true }).run, timeoutMs: 25 });
  expect(() => vault.read(key, 1)).toThrow(expect.objectContaining({ code: 'EXTERNAL_UNAVAILABLE', location: 'credential.keychain' }));
  expect(() => vault.remove(key, 1)).toThrow(expect.objectContaining({ code: 'EXTERNAL_UNAVAILABLE' }));
});
