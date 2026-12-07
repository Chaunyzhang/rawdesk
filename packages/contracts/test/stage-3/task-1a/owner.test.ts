import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { operations, trustChallengeRequest, type TrustSubject } from '@rawdesk/contracts/devices';
import { getValidator as devices } from '@rawdesk/contracts/devices/validate';
import { isChallengeControl, ownerChallengeBytes, scopeGrantKeys,
  type DeviceOwnerChallenge, type OwnerChallenge, type ScopeGrant } from '@rawdesk/contracts/owner';
import { getValidator as owner } from '@rawdesk/contracts/owner/validate';

const instance = { deviceId: 'A', instanceId: 'alpha' };
const company = { ...instance, companyId: 'studio' };
const subject: TrustSubject = { peer: { address: { deviceId: 'B', instanceId: 'beta' }, mode: 'company',
  companyId: 'studio', fingerprint: 'a'.repeat(64) }, connectionGeneration: 2 };
const targetId = 'devices.trust:["B","beta"]';
const pair = { method: 'devices.pair', expectedVersion: 0, params: { subject, pairingId: 'pair-session' } } as const;
const control = { principal: 'owner', controlId: 'desk', address: instance } as const;
const challenge = { challengeId: 'nonce', controlId: 'desk', expiresAtMs: 90 };
const companyRequest = trustChallengeRequest({ ...pair, target: company });
const deviceRequest = trustChallengeRequest({ ...pair, target: instance });
const companyChallenge: OwnerChallenge = { ...challenge, company, request: companyRequest };
const deviceChallenge: DeviceOwnerChallenge = { ...challenge, kind: 'device', device: instance, request: deviceRequest };
const wire = (target: object, method: string, params: object) => ({ protocolMajor: 1, commandId: 'cmd', target, method, params, expectedVersion: 0 });
const resolveEngine = createRequire(new URL('../../../../../apps/engine/package.json', import.meta.url));

it('signs the original company bytes and the disjoint instance-only challenge', () => {
  expect(companyRequest.operationDigest).toBe('efa27e605a2b6d5595366d69e11d4b63e237ab8c83ca3e2d69c146682c4bcffe');
  expect(deviceRequest.operationDigest).toBe('ae92e30c6409fb17ff8066ba071bcb77082a878a3ff04561e5fd56e5d33d7c5b');
  const originalBytes = '{"challengeId":"nonce","company":{"companyId":"studio","deviceId":"A","instanceId":"alpha"},"controlId":"desk","expiresAtMs":90,"request":{"operation":"devices.pair","operationDigest":"efa27e605a2b6d5595366d69e11d4b63e237ab8c83ca3e2d69c146682c4bcffe","targetId":"devices.trust:[\\"B\\",\\"beta\\"]","targetVersion":0}}';
  expect(Buffer.from(ownerChallengeBytes(companyChallenge)).toString()).toBe(originalBytes);
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const deviceBytes = ownerChallengeBytes(deviceChallenge);
  const signature = sign('sha256', deviceBytes, privateKey);
  expect(verify('sha256', deviceBytes, publicKey, signature)).toBe(true);
  expect(verify('sha256', ownerChallengeBytes(companyChallenge), publicKey, signature)).toBe(false);
  expect(isChallengeControl(control, instance, deviceChallenge)).toBe(true);
  const instanceOnly = { ...instance, companyId: undefined };
  expect(isChallengeControl(control, instanceOnly, deviceChallenge)).toBe(true);
  expect(isChallengeControl(control, instanceOnly, companyChallenge)).toBe(false);
  expect(isChallengeControl(control, company, { ...deviceChallenge, company })).toBe(false);
  expect(isChallengeControl(control, company, companyChallenge)).toBe(true);
  const { company: _missing, ...withoutCompany } = companyChallenge;
  expect(isChallengeControl(control, company, withoutCompany as OwnerChallenge)).toBe(false);
  expect(isChallengeControl(control, company, { ...companyChallenge, kind: 'unknown' } as unknown as OwnerChallenge)).toBe(false);
  expect(isChallengeControl(control, company, deviceChallenge)).toBe(false);
  expect(isChallengeControl({ ...control, principal: 'role' }, instance, deviceChallenge)).toBe(false);
  expect(isChallengeControl({ ...control, controlId: 'another' }, instance, deviceChallenge)).toBe(false);
  const command = (target: object, challenge: OwnerChallenge | DeviceOwnerChallenge) =>
    wire(target, pair.method, { ...pair.params, proof: { signature: signature.toString('base64'), challenge } });
  expect(devices()(command(instance, deviceChallenge))).toBe(true);
  expect(devices()(command(company, companyChallenge))).toBe(true);
  expect(devices()(command(company, deviceChallenge))).toBe(false);
  expect(devices()(command(instance, companyChallenge))).toBe(false);
  expect(devices()({ ...command(company, companyChallenge), method: 'devices.unpair', params: {
    subject, proof: { challenge: companyChallenge, signature: 'reference' },
  } })).toBe(false);
  expect(owner('#/definitions/OwnerChallenge')(deviceChallenge)).toBe(false);
  expect(operations['devices.pair'].callers).toEqual(['trustedOwner']);
  expect(operations['devices.unpair'].mcp).toBeNull();
});

it('resolves old credentials under the installed row and gives the same browser name its own decision', () => {
  const grant: ScopeGrant = { businessId: 'editing', execution: instance, credentialRef: 'same', granted: true };
  const legacy = scopeGrantKeys(grant);
  const browser = { ...grant, resourceKind: 'browserIdentity' } as const;
  const separate = scopeGrantKeys(browser);
  const { grantRef, grantTargetId } = resolveEngine('@rawdesk/privacy/grant');
  expect(legacy).toEqual({ row: grantRef(grant), targetId: grantTargetId(grant) });
  expect(scopeGrantKeys({ ...grant, resourceKind: 'credential' })).toEqual(legacy);
  expect(separate.row.domain).not.toBe(legacy.row.domain);
  expect(separate.targetId).not.toBe(legacy.targetId);
  const { challengeRequest } = resolveEngine('@rawdesk/command-runtime/owner-authorize');
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const proofs = (g: ScopeGrant, target = scopeGrantKeys(g).targetId) => {
    const cmd = wire(company, 'privacy.setGrant', { grant: g });
    const issued = { ...challenge, company, request: challengeRequest(cmd, target) };
    const signature = sign('sha256', ownerChallengeBytes(issued), privateKey).toString('base64');
    return { ...cmd, params: { grant: g, proof: { challenge: issued, signature } } };
  };
  expect(owner()(proofs(grant))).toBe(true);
  expect(devices()(proofs(browser))).toBe(true);
  expect(devices()(proofs(browser, legacy.targetId))).toBe(false);
  for (const credential of [grant, { ...grant, resourceKind: 'credential' } as const]) {
    expect(devices()(proofs(credential))).toBe(true);
    expect(devices()(proofs(credential, separate.targetId))).toBe(false);
    const otherOperation = proofs(credential);
    otherOperation.params.proof.challenge.request.operation = 'devices.pair';
    expect(devices()(otherOperation)).toBe(false);
  }
  const versioned = owner('#/definitions/VersionedGrant');
  const runtimeAvailability = { available: false, reason: '本构建尚无浏览实例运行时' };
  expect(versioned({ grant, version: 1 })).toBe(true);
  expect(versioned({ grant: browser, version: 1, runtimeAvailability })).toBe(true);
  expect(versioned({ grant: browser, version: 1, runtimeAvailability: { reason: '未观测' } })).toBe(false);
  expect(versioned({ grant, version: 1, runtimeAvailability })).toBe(false);
  expect(owner()(proofs(browser))).toBe(false);
});

it('maps a peer identity denial through the company writer without consuming the decision', () => {
  const { openCompanyDatabase } = resolveEngine('@rawdesk/sqlite-store/company-db');
  const { companyTransactions } = resolveEngine('@rawdesk/sqlite-store/writer');
  const { executeOwnerChange, issueOwnerChallenge } = resolveEngine('@rawdesk/command-runtime/owner-authorize');
  const db: DatabaseSync = openCompanyDatabase({ path: ':memory:', company });
  try {
    const writer = companyTransactions(db, company);
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const registered = { ...control, publicKey };
    const caller = { principal: 'owner', subjectId: 'boss', source: instance, sourceGeneration: 1 };
    const now = () => 10;
    const issued = issueOwnerChallenge(writer, { protocolMajor: 1, commandId: 'challenge', target: company,
      method: 'owner.challenge', params: companyRequest }, caller, registered, now);
    expect(issued.status).toBe('applied');
    const proof = { challenge: issued.result, signature: sign('sha256', ownerChallengeBytes(issued.result), privateKey).toString('base64') };
    const change = wire(company, pair.method, { ...pair.params, proof });
    for (const [code, retry] of [['PEER_IDENTITY_MISMATCH', 'none'], ['HOST_OFFLINE', 'sameCommand']]) {
      const result = executeOwnerChange(writer, change, caller, registered, { row: { domain: 'devices.trust', id: 'peer' }, targetId },
        () => { throw Object.assign(new Error('devices.peer'), { code, location: 'devices.peer' }); }, now);
      expect(result).toMatchObject({ status: 'failed', error: { code, retry } });
    }
    expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='owner.decision'").get()?.n).toBe(0);
  } finally { db.close(); }
});
