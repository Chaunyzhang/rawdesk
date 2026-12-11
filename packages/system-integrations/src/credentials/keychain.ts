import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

// Where a registered credential value lives. The key is a hex digest (see credentialKey in @rawdesk/contracts/owner).
// Each value is kept with its stamp, the registry row version of the save that set it. Row versions only grow, also
// across a removal and a new registration, so a value written late by an older save or left behind by a removal never
// passes for the current one.
export interface CredentialVault {
  // The value stored with exactly this stamp; any other stamp reads as no value.
  read(key: string, stamp: number): string | undefined;
  // Leaves a value with a newer stamp in place.
  write(key: string, stamp: number, secret: string): void;
  // Removes a value older than the removal's stamp; a newer one stays.
  remove(key: string, stamp: number): void;
}

export const keychainService = 'RawDesk credential';
const security = '/usr/bin/security';
const notFound = 44;

function checkKey(key: string) {
  if (!/^[0-9a-f]{64}$/.test(key)) throw Object.assign(new Error('credential.key'), { code: 'INVALID_ARGUMENT', location: 'credential.key' });
}

function failure(step: string) {
  return Object.assign(new Error('Keychain ' + step + ' failed'), { code: 'EXTERNAL_UNAVAILABLE', location: 'credential.keychain' });
}

export type KeychainOptions = {
  // A keychain file to use instead of the login keychain (test instances use their own test keychain).
  keychain?: string;
  // Upper bound on each /usr/bin/security call. A locked keychain or a pending system dialog then fails the call
  // instead of holding the caller.
  timeoutMs?: number;
  run?: typeof spawnSync;
};

// The macOS keychain through /usr/bin/security. The value never appears in an argument list: it is written as hex on the
// standard input of `security -i`, and stored as `<stamp>:<hex>` so any text, newlines included, reads back intact.
export function macKeychain({ keychain, timeoutMs, run = spawnSync }: KeychainOptions = {}): CredentialVault {
  if (keychain !== undefined && /["\n\\]/.test(keychain)) {
    throw Object.assign(new Error('credential.keychain'), { code: 'INVALID_ARGUMENT', location: 'credential.keychain' });
  }
  const file = keychain === undefined ? [] : [keychain];
  const bounded = timeoutMs === undefined ? {} : { timeout: timeoutMs, killSignal: 'SIGKILL' as const };
  function stored(key: string) {
    checkKey(key);
    const found = run(security, ['find-generic-password', '-s', keychainService, '-a', key, '-w', ...file],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...bounded });
    if (found.status === notFound) return;
    const match = /^(\d+):((?:[0-9a-f]{2})*)\n?$/.exec(String(found.stdout ?? ''));
    if (found.status !== 0 || !match) throw failure('read');
    return { stamp: Number(match[1]), value: Buffer.from(match[2]!, 'hex').toString('utf8') };
  }
  return {
    read(key, stamp) {
      const item = stored(key);
      return item?.stamp === stamp ? item.value : undefined;
    },
    write(key, stamp, secret) {
      checkKey(key);
      if (typeof secret !== 'string' || !secret.length) throw Object.assign(new Error('credential.value'), { code: 'INVALID_ARGUMENT', location: 'credential.value' });
      if ((stored(key)?.stamp ?? 0) > stamp) return;
      const hex = Buffer.from(secret, 'utf8').toString('hex');
      const result = run(security, ['-i'], { input: 'add-generic-password -U -s "' + keychainService + '" -a ' + key + ' -w ' + stamp + ':' + hex +
        file.map(path => ' "' + path + '"').join('') + '\n', encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'], ...bounded });
      // `security -i` reports success even when a command inside fails, so the value is read back.
      if (result.status !== 0) throw failure('write');
      const after = stored(key);
      if (!after || (after.stamp === stamp ? after.value !== secret : after.stamp < stamp)) throw failure('write');
    },
    remove(key, stamp) {
      const item = stored(key);
      if (!item || item.stamp > stamp) return;
      const removed = run(security, ['delete-generic-password', '-s', keychainService, '-a', key, ...file], { stdio: 'ignore', ...bounded });
      if (removed.status !== 0 && removed.status !== notFound) throw failure('remove');
    },
  };
}

// Other systems keep no registered values yet.
export const noVault: CredentialVault = {
  read: () => undefined,
  write() { throw Object.assign(new Error('Keychain unsupported'), { code: 'PROTOCOL_UNSUPPORTED', location: 'credential.keychain' }); },
  remove() { },
};

// The production instance keeps values in the login keychain; any other instance only in `<instance root>/Library/Keychains/test.keychain-db`.
export function credentialVault(instance: { instanceId: string; instanceRoot: string }, options: Omit<KeychainOptions, 'keychain'> = {}) {
  if (process.platform !== 'darwin') return noVault;
  return macKeychain({ ...options,
    ...(instance.instanceId !== 'prod' && { keychain: join(instance.instanceRoot, 'Library', 'Keychains', 'test.keychain-db') }) });
}
