import { expect, it } from 'vitest';
import type { RoundAttempt, RoundRef } from '@rawdesk/contracts/round';
import type { OwnerDecision, ScopeGrant } from '@rawdesk/contracts/owner';
import { grantRef, grantTargetId, listGrants, setGrant, type CredentialScope, type PrivacyReader } from '../../src/grant.js';
import { injectCredentials, workPrompt, type AuthenticatedExecution, type InjectionAudit, type InjectionResult } from '../../src/injection.js';

it('injects each business marker only into its authenticated process and retains only references in the audit', () => {
  const peer = { deviceId: 'executor', instanceId: 'prod' };
  const company = { deviceId: 'holding-mac', instanceId: 'prod', companyId: 'company' };
  const rows = new Map<string, { version: number; value: Record<string, unknown> }>();
  const key = (ref: { domain: string; id: string }) => JSON.stringify([ref.domain, ref.id]);
  const tx: PrivacyReader = { company, readRow: ref => rows.get(key(ref)) };
  function grantFor(businessId: string, granted = true): ScopeGrant {
    return { businessId, execution: peer, credentialRef: 'publishing', granted };
  }
  function commitGrant(grant: ScopeGrant, sequence: number) {
    const decision: OwnerDecision = {
      decisionId: 'decision-' + sequence, commandId: 'grant-' + sequence, challengeId: 'challenge-' + sequence,
      controlId: 'control', operation: 'privacy.setGrant', operationDigest: 'a'.repeat(64),
      targetId: grantTargetId(grant), targetVersion: tx.readRow(grantRef(grant))?.version ?? 0, decidedAtMs: 1000,
    };
    for (const row of setGrant(tx, grant, decision).rows) rows.set(key(row.ref), row.next);
  }
  const environments = new Map<string, Map<string, string>>();
  const attempts = new Map<string, RoundAttempt>();
  const selections = new Map<string, Map<string, number>>();
  function live(businessId: string): AuthenticatedExecution {
    const round: RoundRef = {
      role: { ...company, roleId: 'worker-' + businessId }, roundId: 'round-' + businessId,
      attemptId: 'attempt-' + businessId, sessionId: 'session-' + businessId, occupancyGeneration: 1,
    };
    const snapshot = listGrants({
      watermark: 40, rows: Array.from(rows.values(), row => ({ ref: { domain: 'privacy.grant' }, row })),
    }, company, businessId, 1);
    const selected = new Map(snapshot.grants.map(({ grant, version }) => [grant.credentialRef, version]));
    selections.set(round.attemptId, selected);
    const attempt: RoundAttempt = { state: 'starting', binding: {
      round, businessId, execution: peer, grantVersion: selected.get('publishing')!, accountRef: 'account', accountConfigVersion: '1',
      accountWindowIds: [], model: 'model', relationVersion: 1, driverVersion: '1', settingsVersion: '1', ruleVersion: 1,
    } };
    attempts.set(round.attemptId, attempt);
    const env = new Map<string, string>();
    environments.set(businessId, env);
    return { round, peer, businessId, inject: (ref, secret) => env.set(ref, secret) };
  }
  commitGrant(grantFor('a'), 2);
  commitGrant(grantFor('b'), 3);
  commitGrant({ ...grantFor('b'), credentialRef: 'b-only' }, 4);
  const a = live('a'), b = live('b');
  const resolved: CredentialScope[] = [], audits: InjectionAudit[] = [];
  const marker = (business: string) => 'synthetic-marker-' + business;
  function inject(connection: AuthenticatedExecution, refs = ['publishing']) {
    const selection = selections.get(connection.round.attemptId)!;
    const requested = new Map(refs.map(ref => [ref, selection.get(ref) ?? 0]));
    const { outcomes, changes } = injectCredentials(tx, attempts.get(connection.round.attemptId), connection, requested, scope => {
      resolved.push(scope);
      return marker(scope.businessId);
    });
    expect(changes.rows).toHaveLength(outcomes.length);
    for (const row of changes.rows) {
      expect(row.ref.domain).toBe('privacy.injectionAudit');
      audits.push(row.next.value);
    }
    return outcomes;
  }
  expect(inject(a, ['publishing', 'b-only'])).toEqual([
    { credentialRef: 'publishing', result: 'injected' }, { credentialRef: 'b-only', result: 'notGranted' },
  ]);
  expect(inject(b, ['publishing', 'b-only'])).toEqual([
    { credentialRef: 'publishing', result: 'injected' }, { credentialRef: 'b-only', result: 'injected' },
  ]);
  expect(environments.get('a')).toEqual(new Map([['publishing', marker('a')]]));
  expect(environments.get('b')).toEqual(new Map([['publishing', marker('b')], ['b-only', marker('b')]]));
  commitGrant({ ...grantFor('a'), credentialRef: 'late' }, 41);
  expect(inject(a, ['late'])).toEqual([{ credentialRef: 'late', result: 'notGranted' }]);
  for (const wrong of [
    { ...a, businessId: 'b' }, { ...a, round: { ...a.round, sessionId: b.round.sessionId } },
    { ...a, peer: { ...peer, deviceId: 'other' } }, { ...a, peer: { ...peer, instanceId: 'dev' } },
  ]) expect(inject(wrong)).toEqual([{ credentialRef: 'publishing', result: 'executionMismatch' }]);
  commitGrant(grantFor('a', false), 5);
  expect(inject(a)[0]?.result).toBe('notGranted');
  commitGrant(grantFor('a'), 6);
  expect(inject(a)[0]?.result).toBe('notGranted');
  expect(resolved).toEqual([
    { businessId: 'a', execution: peer, credentialRef: 'publishing' },
    { businessId: 'b', execution: peer, credentialRef: 'publishing' },
    { businessId: 'b', execution: peer, credentialRef: 'b-only' },
  ]);
  expect(audits[0]).toMatchObject({
    identityKind: 'role', subjectId: 'worker-a', operation: 'privacy.inject', result: 'injected',
    authorizationVersion: 1, decisionId: 'decision-2', scope: { credentialRef: 'publishing' },
  });
  expect(JSON.stringify(audits)).not.toContain('synthetic-marker');

  const fresh = live('a'); // Rebind to the newly granted version 3, independent of the company watermark.
  expect(inject(fresh)[0]?.result).toBe('injected');
  const requested = new Map([['publishing', 3]]);
  const failingSink: AuthenticatedExecution = { ...fresh, inject() { throw new Error('fixture'); } };
  const checkResult = (connection: AuthenticatedExecution, resolve: () => string | undefined, expected: InjectionResult) => {
    const result = injectCredentials(tx, attempts.get(fresh.round.attemptId), connection, requested, resolve);
    expect(result.outcomes[0]?.result).toBe(expected);
    expect(result.changes.rows[0]?.next.value.result).toBe(expected);
  };
  checkResult(fresh, () => undefined, 'credentialUnavailable');
  checkResult(failingSink, () => marker('a'), 'effectUnknown');
});

it('checks each credential against its own frozen row version in the same attempt', () => {
  const company = { deviceId: 'host', instanceId: 'prod', companyId: 'company' };
  const peer = { deviceId: 'executor', instanceId: 'prod' };
  const businessId = 'biz';
  const round: RoundRef = {
    role: { ...company, roleId: 'worker' }, roundId: 'round', attemptId: 'attempt', sessionId: 'session', occupancyGeneration: 1,
  };
  const attempt: RoundAttempt = { state: 'inRound', binding: {
    round, execution: peer, businessId, grantVersion: 1, accountRef: 'account', accountConfigVersion: '1',
    accountWindowIds: [], model: 'model', relationVersion: 1, driverVersion: '1', settingsVersion: '1', ruleVersion: 1,
  } };
  const frozen = new Map([['absent', 0], ['allowed', 1], ['changed', 1], ['second-version', 2]]);
  function grantRow(credentialRef: string, version: number) {
    const value = { businessId, execution: peer, credentialRef, granted: true };
    return [grantRef(value).id, { value, version }] as const;
  }
  const rows = new Map([grantRow('absent', 1), grantRow('allowed', 1), grantRow('changed', 2), grantRow('second-version', 2)]);
  const tx: PrivacyReader = { company, readRow: ({ domain, id }) => domain === 'privacy.grant' ? rows.get(id) : undefined };
  const resolved: string[] = [], injected: string[] = [];
  const { outcomes, changes } = injectCredentials(tx, attempt, {
    round, peer, businessId, inject: ref => injected.push(ref),
  }, frozen, ({ credentialRef }) => {
    resolved.push(credentialRef);
    return 'synthetic-marker';
  });
  expect(outcomes).toEqual([
    { credentialRef: 'absent', result: 'notGranted' }, { credentialRef: 'allowed', result: 'injected' },
    { credentialRef: 'changed', result: 'notGranted' }, { credentialRef: 'second-version', result: 'injected' },
  ]);
  expect(resolved).toEqual(['allowed', 'second-version']);
  expect(injected).toEqual(resolved);
  expect(changes.rows.map(({ next: { value } }) => [value.scope.credentialRef, value.authorizationVersion, value.result]))
    .toEqual([['absent', 1, 'notGranted'], ['allowed', 1, 'injected'], ['changed', 2, 'notGranted'], ['second-version', 2, 'injected']]);
});

it('projects only wire fields and real row versions, including revoked and legacy grants', () => {
  const company = { deviceId: 'host', instanceId: 'prod', companyId: 'company' };
  const grant = { businessId: 'a', execution: { deviceId: 'mac', instanceId: 'prod' }, credentialRef: 'ref', granted: true };
  const oldValue = { ...grant, decisionId: 'private-decision', authorizedAt: 281, version: 99,
    execution: { ...grant.execution, internal: 'local-only' } };
  const row = (domain: string, value: Record<string, unknown>, version: number) => ({ ref: { domain }, row: { value, version } });
  const revoked = { ...grant, credentialRef: 'aaa', granted: false };
  const result = listGrants({ watermark: 512, rows: [
    row('privacy.grant', oldValue, 1), row('privacy.grant', { ...oldValue, businessId: 'b' }, 7),
    row('other', oldValue, 8), row('privacy.grant', revoked, 4),
  ] }, company, 'a', 7);
  expect(result).toEqual({ grants: [{ grant: revoked, version: 4 }, { grant, version: 1 }], position: {
    snapshotId: expect.any(String), target: company, filter: { businessId: 'a' }, watermark: 512, connectionGeneration: 7, complete: true,
  } });
});

it('builds the work prompt from the approved role fields', () => {
  const settings = { responsibility: '接单', contextHint: '读材料', escalationHint: '缺原文请联系上级',
    ownerPreference: 'private-marker', credential: 'synthetic-marker' };
  expect(workPrompt(settings)).toBe('接单\n\n读材料\n\n缺原文请联系上级');
});
