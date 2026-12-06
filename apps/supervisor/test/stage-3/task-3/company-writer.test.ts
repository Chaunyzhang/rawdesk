import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trustChallengeRequest, type TrustSubject } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { ownerChallengeBytes } from '@rawdesk/contracts/owner';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it } from 'vitest';

const engine = createRequire(new URL('../../../../engine/package.json', import.meta.url));
const { deviceWriter } = engine('./target/src/runtime/device-routes.js');
const { companyCommit } = engine('./target/src/runtime/writer-commands.js');
const { issueOwnerChallenge } = engine('@rawdesk/command-runtime/owner-authorize');

it('publishes contract-valid devices.changed for a signed first pairing at generation zero', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-pair-event-'));
  const address = { deviceId: 'a', instanceId: 'host' }, company = { ...address, companyId: 'studio' };
  try {
    const db = openCompanyDatabase({ path: join(root, 'company.sqlite'), company });
    try {
      const caller = { principal: 'owner' as const, source: address, sourceGeneration: 1, subjectId: 'owner' };
      const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const control = { address, publicKey, controlId: 'control-test' };
      const writer = companyTransactions(db, company), read = snapshotReader(db);
      const routes = deviceWriter({}, company, db, writer, companyCommit(writer, company, caller), read, { postMessage() {} });
      const subject: TrustSubject = { connectionGeneration: 0, peer: { mode: 'executor', fingerprint: 'b'.repeat(64),
        address: { deviceId: 'b', instanceId: 'exec' }, allowedCompanies: [company] } };
      const pairingId = randomUUID();
      await routes.trust({ action: 'observe', exchange: { pairingId, subject } });
      const pair = { method: 'devices.pair' as const, target: company, commandId: randomUUID(), protocolMajor: 1 as const,
        expectedVersion: 0, params: { pairingId, subject } };
      const issued = issueOwnerChallenge(writer, { protocolMajor: 1, target: company, method: 'owner.challenge', commandId: randomUUID(),
        params: trustChallengeRequest(pair) }, caller, control);
      expect(issued, JSON.stringify(issued.error)).toMatchObject({ status: 'applied' });
      const challenge = issued.result;
      const signature = sign('sha256', ownerChallengeBytes(challenge), privateKey).toString('base64');
      const signed = { ...pair, params: { ...pair.params, proof: { challenge, signature } } };
      const validate = getValidator();
      expect(validate(signed), JSON.stringify(validate.errors)).toBe(true);
      const receipt = await routes.change(signed, caller, control);
      expect(receipt, JSON.stringify(receipt.error)).toMatchObject({ status: 'applied' });
      const event = read({ eventsAfter: 0 }).events.find(event => event.kind === 'devices.changed');
      expect(event?.data).toMatchObject({ peer: subject.peer, state: 'unknown', trustVersion: 1 });
      expect(getValidator('#/definitions/DeviceChanged')(event)).toBe(true);
      await expect(routes.trust({ action: 'reconnect', subject, company }))
        .rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst' } });
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
