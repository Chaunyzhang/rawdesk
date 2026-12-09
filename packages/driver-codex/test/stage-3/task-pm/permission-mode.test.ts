import { expect, it } from 'vitest';
import { codexAsksOwner, codexPermissionModes, codexSandbox, codexThreadPolicy } from '../../../src/capabilities.js';

it('maps each Codex preset to its sandbox and keeps the approval policy for the irreversible list', () => {
  expect(codexPermissionModes.map(row => [row.mode, row.sandbox, row.asks])).toEqual([
    ['read-only', 'read-only', true], ['auto', 'workspace-write', true], ['full-access', 'danger-full-access', false]]);
  expect(codexSandbox('read-only')).toBe('read-only');
  expect(codexSandbox('auto')).toBe('workspace-write');
  expect(codexSandbox(undefined)).toBe(codexThreadPolicy.sandbox);
  expect(codexSandbox('unknown')).toBe(codexThreadPolicy.sandbox);
  expect(codexThreadPolicy.approvalPolicy).toBe('untrusted');
});

it('puts only the escalations a chosen asking mode raises to the owner', () => {
  const command = 'item/commandExecution/requestApproval';
  expect(codexAsksOwner(undefined, command, { reason: 'needs network' })).toBe(false);
  expect(codexAsksOwner('full-access', command, { reason: 'needs network' })).toBe(false);
  expect(codexAsksOwner('auto', command, { reason: 'write outside the workspace' })).toBe(true);
  expect(codexAsksOwner('auto', command, { networkApprovalContext: { host: 'example.com' } })).toBe(true);
  // An untrusted-policy check of an ordinary command is RawDesk's to answer.
  expect(codexAsksOwner('auto', command, {})).toBe(false);
  expect(codexAsksOwner('read-only', 'item/fileChange/requestApproval', {})).toBe(true);
});
