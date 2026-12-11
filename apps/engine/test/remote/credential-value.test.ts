import { createHash } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { credentialKey } from '@rawdesk/contracts/owner';
import type { CredentialVault } from '@rawdesk/system-integrations/credentials/keychain';
import { scopedCredentialValue } from '../../src/execution/peer-grants.js';

const world = { deviceId: 'mac', instanceId: 'test', worldId: 'studio' };
const execution = { deviceId: 'mac', instanceId: 'test' };
const scope = { scope: 'node' as const, worldId: 'studio', scopeId: 'sales', execution, credentialRef: '报价' };
const legacy = 'RAWDESK_CREDENTIAL_' + createHash('sha256').update(JSON.stringify(['node', 'studio', 'sales', 'mac', 'test', '报价'])).digest('hex');
afterEach(() => { delete process.env[legacy]; });

// The committed registry row of 报价 in this world, or none.
const rows = (valueVersion?: number) => ({ world, readRow: (ref: { domain: string; id: string }) =>
  valueVersion !== undefined && ref.domain === 'privacy.credential' && ref.id === JSON.stringify(['studio', '报价'])
    ? { version: 1, value: { credentialRef: '报价', valueVersion } } : undefined });

function vault(values: Record<string, string>, broken = false): CredentialVault & { asked: string[] } {
  const asked: string[] = [];
  return { asked, read(key) { asked.push(key); if (broken) throw Error('locked'); return values[key]; }, write() { }, remove() { } };
}

it('reads a registered credential from this instance and world in the keychain, and only there', () => {
  process.env[legacy] = 'from-environment';
  const key = credentialKey(world, '报价');
  expect(key).not.toBe(credentialKey({ ...world, instanceId: 'other' }, '报价'));
  expect(key).not.toBe(credentialKey({ ...world, worldId: 'other' }, '报价'));
  const keychain = vault({ [key]: 'from-keychain' });
  expect(scopedCredentialValue(rows(2), scope, keychain)).toBe('from-keychain');
  expect(keychain.asked).toEqual([key]);
  expect(scopedCredentialValue(rows(2), scope, vault({}))).toBeUndefined();
  expect(scopedCredentialValue(rows(2), scope, vault({ [key]: 'from-keychain' }, true))).toBeUndefined();
});

it('keeps the per-grant engine environment value for a credential that is not registered or was removed', () => {
  process.env[legacy] = 'from-environment';
  const keychain = vault({ [credentialKey(world, '报价')]: 'stale' });
  expect(scopedCredentialValue(rows(), scope, keychain)).toBe('from-environment');
  expect(scopedCredentialValue(rows(0), scope, keychain)).toBe('from-environment');
  expect(keychain.asked).toEqual([]);
  expect(scopedCredentialValue(rows(1), { ...scope, resourceKind: 'browserIdentity' }, keychain)).toBeUndefined();
});
