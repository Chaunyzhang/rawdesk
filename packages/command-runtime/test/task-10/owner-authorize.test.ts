import { generateKeyPairSync, sign } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { CompanyAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { ChallengeRequest, OwnerChallenge, ScopeGrant } from '@rawdesk/contracts/owner';
import { grantRef, grantTargetId, setGrant } from '@rawdesk/privacy/grant';
import type { AuthenticatedCaller, TransactionPort } from '../../src/ports.js';
import type { RegisteredOwnerControl } from '../../src/owner-authorize.js';

// The engine owns both production packages. Resolve its installed writer without
// making command-runtime depend on sqlite-store (which imports command-runtime).
const engine = createRequire(new URL('../../../../apps/engine/package.json', import.meta.url));
const { challengeRequest, executeOwnerChange, executeSetGrant, issueOwnerChallenge, readOwnerGrants } =
  engine('@rawdesk/command-runtime/owner-authorize') as typeof import('../../src/owner-authorize.js');
const { openCompanyDatabase } = engine('@rawdesk/sqlite-store/company-db') as {
  openCompanyDatabase(options: { path: string; company: CompanyAddress }): DatabaseSync;
};
const { companyTransactions } = engine('@rawdesk/sqlite-store/writer') as {
  companyTransactions(db: DatabaseSync, company: CompanyAddress): TransactionPort;
};
const source = { deviceId: 'mac-a', instanceId: 'test-10' };
const company = { ...source, companyId: 'company-a' };
const caller: AuthenticatedCaller = { source, principal: 'owner', subjectId: 'boss', sourceGeneration: 1 };
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const control: RegisteredOwnerControl = { address: source, controlId: 'control-a', publicKey };
const grant: ScopeGrant = { businessId: 'a', execution: source, credentialRef: 'sample/ref', granted: true };
const change = {
  protocolMajor: 1, commandId: 'grant', target: company, method: 'privacy.setGrant' as const,
  expectedVersion: 0, params: { grant },
};
const now = () => 10_000;
let db: DatabaseSync;
let writer: TransactionPort;
beforeEach(() => {
  db = openCompanyDatabase({ path: ':memory:', company });
  writer = companyTransactions(db, company);
});
afterEach(() => db.close());

function rows(domain: string) {
  return db.prepare('SELECT value_json FROM current_rows WHERE domain=? ORDER BY commit_sequence').all(domain)
    .map(row => JSON.parse(String(row.value_json)) as Record<string, unknown>);
}

function issue(targetId = 'privacy.grant:a:mac-a:test-10:sample/ref') {
  const result = issueOwnerChallenge(writer, {
    protocolMajor: 1, method: 'owner.challenge', commandId: 'challenge', target: company,
    params: challengeRequest(change, targetId),
  }, caller, control, now);
  if (!('result' in result)) throw new Error(result.error.location);
  return result.result;
}

function proofFor(challenge: OwnerChallenge, key = privateKey) {
  // Independent desktop encoding, including the slash in the credential reference.
  const fields = ['challengeId', 'company', 'companyId', 'controlId', 'deviceId', 'expiresAtMs', 'instanceId',
    'operation', 'operationDigest', 'request', 'targetId', 'targetVersion'];
  return { challenge, signature: sign('sha256', Buffer.from(JSON.stringify(challenge, fields)), key).toString('base64') };
}

it('commits one verified decision with the grant, retains the original receipt and refuses reuse', () => {
  const proof = proofFor(issue());
  const command = { ...change, params: { grant, proof } };
  const applied = executeSetGrant(writer, command, caller, control, now);
  expect(applied).toMatchObject({ status: 'applied', result: { version: 1 } });
  expect(executeSetGrant(writer, command, caller, control, now)).toEqual(applied);
  const stale = executeSetGrant(writer, { ...command, commandId: 'stale' }, caller, control, now);
  expect(stale).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'expectedVersion' } });
  const replay = executeSetGrant(writer, { ...command, commandId: 'again', expectedVersion: 1 }, caller, control, now);
  expect(replay).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED', location: 'owner.challenge.consumed' } });
  expect(rows('privacy.grant')).toMatchObject([{ ...grant, decisionId: 'result' in applied && applied.result.decisionId }]);
  expect(rows('owner.decision')).toMatchObject([{ challengeId: proof.challenge.challengeId, commandId: 'grant' }]);
  expect(rows('owner.audit')).toMatchObject([
    { identityKind: 'owner', operation: 'privacy.setGrant', result: 'applied', authorizationVersion: 0,
      targetRef: grantTargetId(grant), controlId: control.controlId },
    { commandId: 'stale', result: 'denied', authorizationVersion: 1 },
    { result: 'denied', authorizationVersion: 1 },
  ]);
  expect(JSON.stringify(rows('owner.audit'))).not.toContain(proof.signature);
  const record = db.prepare('SELECT request_json FROM command_receipts WHERE command_id=?').get('grant');
  expect(String(record?.request_json)).not.toContain(proof.signature);
});

it('returns audited INVALID_ARGUMENT receipts for malformed wire challenges', () => {
  const valid = challengeRequest(change, grantTargetId(grant));
  const inputs = [
    undefined, null, {}, ...['targetId', 'operation', 'operationDigest'].flatMap(field =>
      [undefined, null, '', 17, {}, [valid.operationDigest]].map(value => ({ ...valid, [field]: value }))),
    { ...valid, targetVersion: '0' }, { ...valid, targetVersion: -1 },
  ];
  for (const [i, params] of inputs.entries()) {
    const commandId = 'malformed-' + i;
    expect(issueOwnerChallenge(writer, {
      protocolMajor: 1, method: 'owner.challenge', target: company, commandId, params: params as ChallengeRequest,
    }, caller, control, now)).toMatchObject({
      commandId, status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'owner.challenge.request' },
    });
    const id = (params as Partial<ChallengeRequest> | undefined)?.targetId;
    expect(rows('owner.audit').at(-1)).toMatchObject({
      commandId, result: 'denied', targetRef: typeof id === 'string' && id ? id : 'owner.challenge', authorizationVersion: 0,
    });
  }
  expect(rows('owner.challenge')).toEqual([]);
  expect(rows('owner.audit')).toHaveLength(inputs.length);
});

it('commits only a denial audit on a returned or thrown business refusal and leaves the proof usable', () => {
  const proof = proofFor(issue());
  const command = { ...change, params: { grant, proof } };
  const target = { row: grantRef(grant), targetId: grantTargetId(grant) };
  const refused = { commandId: command.commandId, status: 'failed', error: {
    code: 'INVALID_ARGUMENT', location: 'budget.limit', retry: 'correctInput', correlationId: command.commandId,
  } } as const;
  const run = (business: Parameters<typeof executeOwnerChange>[5]) =>
    executeOwnerChange(writer, command, caller, control, target, business, now);
  expect(run(() => refused)).toEqual(refused);
  expect(run((tx, decision) => setGrant(tx, { ...grant, businessId: 'other' }, decision))).toMatchObject({
    status: 'failed', error: { code: 'ACCESS_DENIED', location: 'owner.proof.target' },
  });
  expect(() => run(() => { throw new Error('storage failure'); })).toThrow('storage failure');
  expect(rows('owner.audit').map(row => row.result)).toEqual(['denied', 'denied']);
  expect(rows('owner.decision')).toEqual([]);
  expect(rows('privacy.grant')).toEqual([]);
  expect(db.prepare('SELECT 1 FROM command_receipts WHERE command_id=?').get(command.commandId)).toBeUndefined();
  expect(executeSetGrant(writer, command, caller, control, now)).toMatchObject({ status: 'applied', result: { version: 1 } });
});

it('returns only the wire grant and its SQLite row version to the trusted reader', async () => {
  const command = { ...change, params: { grant, proof: proofFor(issue()) } };
  executeSetGrant(writer, command, caller, control, now);
  const query = { protocolMajor: 1, commandId: 'read', method: 'privacy.listGrants' as const, target: company, params: { businessId: 'a' } };
  const read = async ({ domains }: { domains: string[] }) => {
    expect(domains).toEqual(['privacy.grant', 'privacy.browserIdentityGrant']);
    const rows = db.prepare('SELECT domain, version, value_json FROM current_rows WHERE domain IN (SELECT value FROM json_each(?))').all(JSON.stringify(domains));
    const watermark = Number(db.prepare('SELECT commit_sequence FROM company_state WHERE singleton=1').get()?.commit_sequence);
    return { watermark, rows: rows.map(({ domain, version, value_json }) => ({
      ref: { domain: String(domain) }, row: { version: Number(version), value: JSON.parse(String(value_json)) },
    })) };
  };
  const snapshot = await readOwnerGrants(company, query, caller, control, 3, read);
  expect(snapshot.grants).toEqual([{ grant, version: 1 }]);
  expect(snapshot.position).toMatchObject({ target: company, filter: { businessId: 'a' }, watermark: 2, connectionGeneration: 3, complete: true });
  await expect(readOwnerGrants(company, query, { ...caller, principal: 'role' }, undefined, 3, () => { throw new Error('entered reader'); }))
    .rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  await expect(readOwnerGrants(company, { ...query, params: { businessId: 'a', cursor: 'unknown' } }, caller, control, 3,
    () => { throw new Error('entered reader'); })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
});

it('leaves the grant and decision untouched for expired, wrong-target, changed-operation or invalid proofs', () => {
  const challenge = issue();
  const proof = proofFor(challenge);
  const submit = (params: { grant: ScopeGrant; proof: typeof proof }, clock = now, registered = control) =>
    executeSetGrant(writer, { ...change, params }, caller, registered, clock);
  const cases = [
    [submit({ grant, proof }, () => challenge.expiresAtMs), 'owner.challenge.expired'],
    [submit({ grant: { ...grant, businessId: 'b' }, proof }), 'owner.challenge.operation'],
    [submit({ grant: { ...grant, granted: false }, proof }), 'owner.challenge.operation'],
    [submit({ grant, proof: proofFor({ ...challenge, company: { ...company, instanceId: 'other' } }) }), 'owner.challenge.binding'],
    [submit({ grant, proof }, now, { ...control, controlId: 'control-b' }), 'owner.challenge.binding'],
    [submit({ grant, proof: proofFor(challenge, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey) }),
      'owner.proof.signature'],
  ] as const;
  for (const [receipt, location] of cases) {
    expect(receipt).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED', location } });
  }
  expect(rows('privacy.grant')).toEqual([]);
  expect(rows('owner.decision')).toEqual([]);
  expect(rows('owner.audit').map(a => a.result)).toEqual(cases.map(() => 'denied'));
});

it('rolls back consumption when the business write conflicts and allows the original authorized command to commit', () => {
  const proof = proofFor(issue());
  const command = { ...change, params: { grant, proof } };
  const ref = grantRef(grant);
  const target = { row: ref, targetId: grantTargetId(grant) };
  const result = executeOwnerChange(writer, command, caller, control, target, () => ({
    rows: [{ ref, expectedVersion: 5, next: { version: 6, value: grant } }],
  }), now);
  expect(result).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT' } });
  expect(rows('owner.decision')).toEqual([]);
  expect(rows('privacy.grant')).toEqual([]);
  expect(rows('owner.audit').map(a => a.result)).toEqual(['denied']);
  expect(executeSetGrant(writer, command, caller, control, now)).toMatchObject({ status: 'applied' });
});

it('denies ordinary owner and role connections for all three brakes, including a replay of a trusted receipt', () => {
  const proof = proofFor(issue());
  const regularRole: AuthenticatedCaller = { ...caller, principal: 'role', subjectId: 'worker' };
  const methods = ['privacy.setGrant', 'budget.setLimit', 'approvals.setRules'];
  for (const method of methods) {
    const request: WireCommandEnvelope = { ...change, method, params: { ...change.params, proof, controlId: control.controlId } };
    for (const ordinary of [caller, regularRole]) {
      const receipt = executeOwnerChange(writer, request, ordinary, undefined,
        { targetId: 'fixture', row: { domain: method, id: 'fixture' } }, () => { throw new Error('entered business'); }, now);
      expect(receipt).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED', location: 'owner.control' } });
    }
  }
  const challengeAgain = issueOwnerChallenge(writer, {
    protocolMajor: 1, method: 'owner.challenge', commandId: 'challenge', target: company, params: proof.challenge.request,
  }, caller, undefined, now);
  expect(challengeAgain).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
  const otherControl = issueOwnerChallenge(writer, {
    protocolMajor: 1, method: 'owner.challenge', commandId: 'challenge', target: company, params: proof.challenge.request,
  }, caller, { ...control, controlId: 'control-b' }, now);
  expect(otherControl).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
  expect(rows('owner.decision')).toEqual([]);
  expect(rows('privacy.grant')).toEqual([]);
  expect(rows('owner.audit').filter(entry => entry.identityKind === 'role')).toHaveLength(3);
});
