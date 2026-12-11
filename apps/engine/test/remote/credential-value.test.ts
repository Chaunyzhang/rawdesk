import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { credentialKey } from '@rawdesk/contracts/owner';
import type { CredentialVault } from '@rawdesk/system-integrations/credentials/keychain';
import { runWithTestCredentials, scopedCredentialValue } from '../../src/execution/peer-grants.js';

const world = { deviceId: 'mac', instanceId: 'test', worldId: 'studio' };
const execution = { deviceId: 'mac', instanceId: 'test' };
const scope = { scope: 'node' as const, worldId: 'studio', scopeId: 'sales', execution, credentialRef: '报价' };
const legacy = 'RAWDESK_CREDENTIAL_' + createHash('sha256').update(JSON.stringify(['node', 'studio', 'sales', 'mac', 'test', '报价'])).digest('hex');
const environment = { [legacy]: 'from-environment' };

// The committed registry row of 报价 in this world at a row version, or none.
const rows = (valueVersion?: number, version = 1) => ({ world, readRow: (ref: { domain: string; id: string }) =>
  valueVersion !== undefined && ref.domain === 'privacy.credential' && ref.id === JSON.stringify(['studio', '报价'])
    ? { version, value: { credentialRef: '报价', valueVersion } } : undefined });

// Values with the stamp they were stored at, like the keychain keeps them.
function vault(values: Record<string, { stamp: number; value: string }>, broken = false): CredentialVault & { asked: string[] } {
  const asked: string[] = [];
  return { asked, read(key, stamp) {
    asked.push(key);
    if (broken) throw Error('locked');
    return values[key]?.stamp === stamp ? values[key].value : undefined;
  }, write() { }, remove() { } };
}

it('reads a registered credential from this instance and world in the keychain, and only the value of its current save', () =>
  runWithTestCredentials(environment, () => {
    const key = credentialKey(world, '报价');
    expect(key).not.toBe(credentialKey({ ...world, instanceId: 'other' }, '报价'));
    expect(key).not.toBe(credentialKey({ ...world, worldId: 'other' }, '报价'));
    // Registered, removed, registered again and replaced: valueVersion 2 at registry row version 5.
    const keychain = vault({ [key]: { stamp: 5, value: 'from-keychain' } });
    expect(scopedCredentialValue(rows(2, 5), scope, keychain)).toBe('from-keychain');
    expect(keychain.asked).toEqual([key]);
    // The value written by an older save, or left by a removal, is not the current one.
    expect(scopedCredentialValue(rows(3, 6), scope, keychain)).toBeUndefined();
    expect(scopedCredentialValue(rows(2, 5), scope, vault({}))).toBeUndefined();
    expect(scopedCredentialValue(rows(2, 5), scope, vault({ [key]: { stamp: 5, value: 'from-keychain' } }, true))).toBeUndefined();
  }));

it('keeps the per-grant engine environment value for a credential that is not registered or was removed', () =>
  runWithTestCredentials(environment, () => {
    const keychain = vault({ [credentialKey(world, '报价')]: { stamp: 1, value: 'stale' } });
    expect(scopedCredentialValue(rows(), scope, keychain)).toBe('from-environment');
    expect(scopedCredentialValue(rows(0, 2), scope, keychain)).toBe('from-environment');
    expect(keychain.asked).toEqual([]);
    expect(scopedCredentialValue(rows(1), { ...scope, resourceKind: 'browserIdentity' }, keychain)).toBeUndefined();
  }));
