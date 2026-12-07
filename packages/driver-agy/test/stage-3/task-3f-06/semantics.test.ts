import { createHash } from 'node:crypto';
import { canonicalJson } from '@rawdesk/contracts/base';
import { expect, it } from 'vitest';
import { agyArguments, agyResumeEvidence } from '../../../src/capabilities.js';

it('uses ACP mode and setting values while accepting translated labels and transport changes', () => {
  const observed = { sourceRef: 'acp/session/new', handshake: { executableVersion: '1', resume: true, load: false, append: true },
    modes: { currentModeId: 'manual' }, configOptions: [{ id: 'permission', currentValue: 'ask', name: 'Approval' }], model: 'model' };
  const work = { cwd: '/work', configDir: '/profile' };
  const original = agyResumeEvidence(work, agyArguments, observed);
  expect(agyResumeEvidence(work, ['acp', '--include-default-customizations=false'], { ...observed,
    configOptions: [{ id: 'permission', currentValue: 'ask', name: '审批' }] })).toEqual(original);
  expect(agyResumeEvidence(work, agyArguments, { ...observed, modes: { currentModeId: 'auto' } }).authorizationDigest)
    .not.toBe(original.authorizationDigest);
  expect(agyResumeEvidence(work, agyArguments, { ...observed, model: 'other' }).executionDigest).not.toBe(original.executionDigest);
});

it('hashes option IDs in the same ordinal order across locales', () => {
  const option = (id: string) => ({ id, currentValue: 'on' });
  const observed = { sourceRef: 'new', model: 'model', modes: { currentModeId: 'manual' },
    handshake: { executableVersion: '1', resume: true, load: false, append: true }, configOptions: ['ä', 'Z', 'a'].map(option) };
  const expected = createHash('sha256').update(canonicalJson({ mcp: 'rawdesk', permission: 'session/request_permission',
    customizations: ['--include-default-customizations=false'], currentMode: 'manual', options: [['Z', 'on'], ['a', 'on'], ['ä', 'on']] })).digest('hex');
  expect(agyResumeEvidence({}, agyArguments, observed).authorizationDigest).toBe(expected);
  expect(agyResumeEvidence({}, agyArguments, { ...observed, configOptions: observed.configOptions.reverse() }).authorizationDigest).toBe(expected);
});
