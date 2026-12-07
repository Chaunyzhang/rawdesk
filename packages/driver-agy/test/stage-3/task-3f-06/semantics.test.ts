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
