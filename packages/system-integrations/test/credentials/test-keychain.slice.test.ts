import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { credentialVault, keychainService } from '../../src/credentials/keychain.js';

const key = 'cd'.repeat(32);

// The real /usr/bin/security on a test instance's own keychain file; the login keychain is never touched.
it.skipIf(process.platform !== 'darwin')('keeps a test instance\'s values in its own test keychain, and a late older save or removal never replaces a newer value', () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-test-keychain-'));
  const keychain = join(root, 'Library', 'Keychains', 'test.keychain-db');
  mkdirSync(join(root, 'Library', 'Keychains'), { recursive: true });
  try {
    expect(spawnSync('/usr/bin/security', ['create-keychain', '-p', randomBytes(16).toString('hex'), keychain]).status).toBe(0);
    // Reads go to the test keychain before anything is written: a vault on the login keychain fails here.
    expect(spawnSync('/usr/bin/security', ['add-generic-password', '-s', keychainService, '-a', key, '-w',
      '1:' + Buffer.from('placed').toString('hex'), keychain]).status).toBe(0);
    const vault = credentialVault({ instanceId: 'dev-7', instanceRoot: root });
    expect(vault.read(key, 1)).toBe('placed');
    const secret = '值 "two"\nlines';
    vault.write(key, 2, secret);
    expect(spawnSync('/usr/bin/security', ['find-generic-password', '-s', keychainService, '-a', key, keychain]).status).toBe(0);
    expect(vault.read(key, 2)).toBe(secret);
    expect(vault.read(key, 1)).toBeUndefined();
    vault.write(key, 1, 'older');
    expect(vault.read(key, 2)).toBe(secret);
    vault.remove(key, 1);
    expect(vault.read(key, 2)).toBe(secret);
    vault.remove(key, 3);
    expect(vault.read(key, 2)).toBeUndefined();
    expect(spawnSync('/usr/bin/security', ['find-generic-password', '-s', keychainService, '-a', key, keychain]).status).toBe(44);
  } finally {
    spawnSync('/usr/bin/security', ['delete-keychain', keychain]);
    rmSync(root, { recursive: true, force: true });
  }
});
