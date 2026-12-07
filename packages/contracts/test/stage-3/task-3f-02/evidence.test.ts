import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { loginObservationFor, type AccountProbeResult } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { compareResumeEvidence, legacyConfigurationDigest, type ResumeComparisonInput,
  type ResumeEvidence } from '@rawdesk/contracts/session-resume';

const previous = new URL('../../../../../fixtures/upgrades/stage-3f-02/', import.meta.url);
const vectors = JSON.parse(readFileSync(new URL('legacy-digests.json', previous), 'utf8')) as {
  name: string; input: unknown[] | Record<string, unknown>; sha256: string;
}[];
const runtime = { execution: { deviceId: 'local', instanceId: 'one' }, driverId: 'claude', platform: 'darwin-arm64',
  authMode: 'subscription', accountRef: 'slot', accountConfigVersion: '3', configurationDigest: vectors[0]!.sha256 } as const;
const evidence: ResumeEvidence = { version: 1, sourceRef: 'launch/1', executionDigest: 'a'.repeat(64), authorizationDigest: 'b'.repeat(64) };
const saved = { runtime, resumeEvidence: evidence };
const peer = (patch: Partial<ResumeEvidence>): ResumeComparisonInput => ({
  runtime: { ...runtime, configurationDigest: 'different legacy launch bytes' }, resumeEvidence: { ...evidence, ...patch },
});

it.each(vectors)('preserves the frozen UTF-8 legacy digest for $name', ({ input, sha256 }) => {
  expect(legacyConfigurationDigest(input)).toBe(sha256);
});

it('compares legacy bytes in both mixed directions and uses the observed v1 digests when both have them', () => {
  const old = { runtime };
  expect(compareResumeEvidence(old, old)).toBe('compatible');
  expect(compareResumeEvidence(old, saved)).toBe('compatible');
  expect(compareResumeEvidence(saved, old)).toBe('compatible');
  expect(compareResumeEvidence(old, peer({}))).toBe('incompatible');
  expect(compareResumeEvidence(peer({}), old)).toBe('incompatible');
  expect(compareResumeEvidence(saved, peer({ sourceRef: 'another observation' }))).toBe('compatible');
  for (const mismatch of [{ executionDigest: 'c'.repeat(64) }, { authorizationDigest: 'c'.repeat(64) }]) {
    expect(compareResumeEvidence(saved, { runtime, resumeEvidence: { ...evidence, ...mismatch } })).toBe('incompatible');
  }
});

it('keeps execution and login identities exact even when both semantic digests match', () => {
  for (const change of [{ execution: { ...runtime.execution, deviceId: 'other' } },
    { execution: { ...runtime.execution, instanceId: 'other' } }, { driverId: 'other' }, { platform: 'other' },
    { authMode: 'apiKey' as const }, { accountRef: 'other' }, { accountConfigVersion: '4' }]) {
    expect(compareResumeEvidence(saved, { ...saved, runtime: { ...runtime, ...change } })).toBe('incompatible');
  }
  expect(compareResumeEvidence(saved, { ...saved, runtime: { ...runtime, accountRef: '' } })).toBe('unverified');
});

it('refuses unknown and incomplete evidence without falling back to a matching old digest', () => {
  const wire = getValidator('#/definitions/ResumeEvidence');
  expect(wire(evidence)).toBe(true);
  for (const next of [{ ...evidence, version: 2 }, { ...evidence, sourceRef: '' }, { ...evidence, executionDigest: 'short' },
    { ...evidence, authorizationDigest: '' }, { ...evidence, newPermission: true }]) {
    expect(wire(next)).toBe(false);
    expect(compareResumeEvidence(saved, { runtime, resumeEvidence: next })).toBe('unverified');
    expect(compareResumeEvidence({ runtime, resumeEvidence: next }, { runtime })).toBe('unverified');
  }
});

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
