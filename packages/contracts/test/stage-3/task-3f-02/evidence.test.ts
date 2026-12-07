import { expect, it } from 'vitest';
import { loginObservationFor, type AccountProbeResult } from '@rawdesk/contracts/harness';

it('carries login trust only alongside the matching private probe evidence', () => {
  const reading: AccountProbeResult = { authenticated: true,
    state: { state: 'unknown', accountRef: 'slot', observedAtMs: 0, sourceRef: 'probe/1' } };
  expect(loginObservationFor(reading)).toBeUndefined();
  const declaration = { boundUsageProbe: true, loginOnlyRecovery: true };
  expect(loginObservationFor(reading, declaration)).toBeUndefined();
  expect(loginObservationFor({ ...reading, loginObservation: declaration, boundUsage: true })).toEqual(declaration);
  expect(loginObservationFor({ ...reading, boundUsage: true }, { boundUsageProbe: true })).toEqual({ boundUsageProbe: true });
  expect(loginObservationFor({ ...reading, subjectId: 'subject', identitySource: 'official/1' }, declaration))
    .toEqual({ loginOnlyRecovery: true });
  expect(loginObservationFor({ ...reading, subjectId: 'subject' }, declaration)).toBeUndefined();
  expect(loginObservationFor({ ...reading, authenticated: false, boundUsage: true }, declaration)).toBeUndefined();
  expect(loginObservationFor({ ...reading, state: { state: 'unknown', accountRef: 'slot' }, boundUsage: true }, declaration)).toBeUndefined();
  expect(loginObservationFor({ ...reading, boundUsage: true, state: { ...reading.state!, state: 'loginRequired' } }, declaration)).toBeUndefined();
  expect(reading.state?.state).toBe('unknown');
});
