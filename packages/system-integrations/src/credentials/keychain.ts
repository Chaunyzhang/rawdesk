import { spawnSync } from 'node:child_process';

// Where a registered credential value lives. The key is a hex digest (see credentialKey in @rawdesk/contracts/owner).
export interface CredentialVault {
  read(key: string): string | undefined;
  write(key: string, secret: string): void;
  remove(key: string): void;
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

// The macOS login keychain through /usr/bin/security. The value never appears in an argument list: it is written
// as hex on the standard input of `security -i`, and stored as that hex so any text, newlines included, reads back intact.
export function macKeychain(run: typeof spawnSync = spawnSync): CredentialVault {
  function read(key: string) {
    checkKey(key);
    const found = run(security, ['find-generic-password', '-s', keychainService, '-a', key, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (found.status === notFound) return;
    const hex = String(found.stdout ?? '').replace(/\n$/, '');
    if (found.status !== 0 || !/^(?:[0-9a-f]{2})*$/.test(hex)) throw failure('read');
    return Buffer.from(hex, 'hex').toString('utf8');
  }
  return {
    read,
    write(key, secret) {
      checkKey(key);
      if (typeof secret !== 'string' || !secret.length) throw Object.assign(new Error('credential.value'), { code: 'INVALID_ARGUMENT', location: 'credential.value' });
      const hex = Buffer.from(secret, 'utf8').toString('hex');
      const stored = run(security, ['-i'], { input: 'add-generic-password -U -s "' + keychainService + '" -a ' + key + ' -w ' + hex + '\n',
        encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'] });
      // `security -i` reports success even when a command inside fails, so the value is read back.
      if (stored.status !== 0 || read(key) !== secret) throw failure('write');
    },
    remove(key) {
      checkKey(key);
      const removed = run(security, ['delete-generic-password', '-s', keychainService, '-a', key], { stdio: 'ignore' });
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

export const credentialVault = () => process.platform === 'darwin' ? macKeychain() : noVault;
