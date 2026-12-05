import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '@rawdesk/contracts/base';
import { trustChallengeRequest, type TrustSubject } from '@rawdesk/contracts/devices';
import { expect, it } from 'vitest';

const verifier = fileURLToPath(new URL('../../../../../packages/system-integrations/target/test/task-s1owner/confirmation-proof', import.meta.url));
const endpoint = { instanceId: 'test', deviceId: 'this-mac' };
const company = { ...endpoint, companyId: 'company-a' };
const address = { deviceId: 'peer-device', instanceId: 'peer-instance' };

function confirm(challenge: object, details?: string) {
  const input = { challenge: canonicalJson(challenge), ...(details && { packet: { details } }),
    shown: (challenge as { request: { operationDigest: string } }).request.operationDigest };
  return JSON.parse(execFileSync(verifier, [], { input: JSON.stringify(input), encoding: 'utf8' }));
}

it.runIf(process.platform === 'darwin')('shows the signed peer fingerprint, role and companies before signing the exact company or device bytes', () => {
  const companyPeer = { address, fingerprint: '1'.repeat(64), mode: 'company', companyId: 'company-b' } as const;
  const executorPeer = { address, fingerprint: '2'.repeat(64), mode: 'executor', allowedCompanies: [company] } as const;
  for (const onCompany of [true, false]) {
    const subject: TrustSubject = { peer: onCompany ? { ...executorPeer, allowedCompanies: [company] } : companyPeer, connectionGeneration: 4 };
    const target = onCompany ? company : endpoint;
    const action = onCompany ? { method: 'devices.pair' as const, params: { subject, pairingId: 'onsite-exchange' } }
      : { method: 'devices.unpair' as const, params: { subject } };
    const operation = { ...action, target, expectedVersion: 1 };
    const details = canonicalJson(operation);
    const request = trustChallengeRequest(operation);
    const challenge = { ...(onCompany ? { company } : { kind: 'device', device: endpoint }),
      controlId: 'owner', challengeId: 'nonce', request, expiresAtMs: Number.MAX_SAFE_INTEGER };
    const result = confirm(challenge, details);
    expect(result.bytes).toBe(Buffer.from(canonicalJson(challenge)).toString('base64'));
    for (const text of [action.method, address.deviceId, address.instanceId, subject.peer.fingerprint, subject.peer.mode,
      onCompany ? 'company-a' : 'company-b', '连接代次 4']) expect(result.prompt).toContain(text);
    expect(confirm(challenge)).toEqual({ signed: false, error: 'PROTOCOL_UNSUPPORTED' });
    expect(confirm(challenge, details.replace(subject.peer.fingerprint, '0'.repeat(64)))).toEqual({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
    expect(confirm({ ...challenge, request: { ...request, targetId: 'devices.trust:["other","pair"]' } }, details))
      .toEqual({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
    expect(confirm({ ...challenge, company, kind: 'device', device: endpoint }, details)).toEqual({ signed: false, error: 'INVALID_ARGUMENT' });
  }
});
