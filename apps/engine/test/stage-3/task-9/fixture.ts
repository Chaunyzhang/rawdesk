import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { startCollection } from '../../../src/runtime/final-collection.js';
import { mailEvidence } from '../../../src/memory/mail-evidence.js';
import { readFinalChanges, readFinalPosition, resolveFinalChange } from '../../../src/memory/consume-final.js';
import type { FinalReaders } from '../../../src/runtime/final-reader.js';
import { companyFile, type Start } from '../../../src/runtime/writer-config.js';

export const A = { deviceId: 'device-a', instanceId: 'test-a', companyId: 'company-a' };
export const B = { deviceId: 'device-b', instanceId: 'test-b', companyId: 'company-b' };
export const editor = (company: CompanyAddress) => ({ ...company, roleId: 'editor' });

export function proofCompany(root: string, company: CompanyAddress) {
  const instanceRoot = join(root, company.instanceId);
  mkdirSync(instanceRoot);
  const { deviceId, instanceId } = company;
  const source = { deviceId, instanceId };
  const options = { launch: randomUUID(), instance: source, endpoint: { instanceId, instanceRoot } } as Start;
  const path = companyFile(options, company.companyId);
  mkdirSync(dirname(path), { recursive: true });
  const db = openCompanyDatabase({ company, path, testSkipFullfsync: true });
  const transactions = companyTransactions(db, company);
  const owner = { source, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: company.deviceId, rootId: 'office', relativePath: '.' };
  const seed = companyCommit(transactions, company, owner);
  seed('fixture.organization', tx => tx.apply({ rows: [
    { ref: { domain: 'organization.company', id: company.companyId }, expectedVersion: 0, next: { version: 1,
      value: { office: workspace, roleIds: ['editor'] } } },
    { ref: { domain: 'organization.role', id: 'editor' }, expectedVersion: 0, next: { version: 1,
      value: { displayName: 'Editor', scope: 'company' } } },
    { ref: { domain: 'occupancy.current', id: 'editor' }, expectedVersion: 0, next: { version: 1,
      value: { occupancyGeneration: 1 } } },
  ] }));
  const unexpected = () => { throw new Error('Unexpected collection source'); };
  const evidence: Parameters<typeof resolveFinalChange>[2] = { mail: mailEvidence(db, company.companyId), event: () => [],
    round: unexpected, owner: unexpected, approval: unexpected };
  const readers: FinalReaders = { companyReader: unexpected, finalReader: () => ({ async close() {}, async request(query: Parameters<ReturnType<FinalReaders['finalReader']>['request']>[0]) {
    if (query.kind === 'position') return readFinalPosition(db);
    if (query.kind === 'changes') return readFinalChanges(db, query.after);
    if (query.kind === 'resolve') return resolveFinalChange(db, query.change, evidence);
    throw new Error('Unexpected collection query');
  } }), async closeFinalReaders() { return []; } };
  const collection = startCollection(readers, options, company, db, transactions);
  const commit = companyCommit(collection.writer, company, owner);
  return { company, db, owner, workspace, options, writer: collection.writer, collection, commit,
    async close() { try { await collection.close(); } finally { db.close(); } } };
}
