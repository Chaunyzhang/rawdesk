import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { trustRef } from '@rawdesk/privacy/device-trust';
import type { RemoteStreamSegment } from '@rawdesk/contracts/tree';
import { archiveBinding } from '@rawdesk/artifact-store/raw-segments';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { archiveRemote } from '../../../src/execution/peer-archive.js';
import type { Launch, PeerRoute } from '../../../src/execution/peer-placement.js';
import { put } from '../../../src/execution/wake.js';

it('commits only authenticated original ranges, deduplicates retries and fills the gap', () => {
  const launch: Launch = JSON.parse(readFileSync(new URL('../../../../../packages/contracts/test/stage-3/task-1b/wire.json', import.meta.url), 'utf8')).remoteOpen.launch;
  const { tree, permit, header } = launch, { round, execution } = permit.binding;
  const { companyId } = round.role, company = { ...header.sender, companyId };
  const db = openCompanyDatabase({ path: ':memory:', company });
  try {
    const commit = companyCommit(companyTransactions(db, company), company, { principal: 'owner', subjectId: 'owner', source: header.sender, sourceGeneration: 1 });
    const peer = { mode: 'executor' as const, address: execution, fingerprint: 'a'.repeat(64), allowedCompanies: [company] };
    const { connectionGeneration, engineLaunchId } = header;
    const route: PeerRoute = { company, execution, connectionGeneration, engineLaunchId, commandVersions: {}, trustVersion: 1,
      subject: { peer, connectionGeneration }, accountRef: permit.binding.accountRef };
    commit('setup', tx => {
      put(tx, trustRef(execution), { paired: true, peer, connectionGeneration, decisionId: 'paired' });
      put(tx, { domain: 'execution.remoteLaunch', id: round.attemptId }, launch);
      put(tx, { domain: 'occupancy.attempt', id: round.attemptId }, { tree, binding: permit.binding });
      put(tx, { domain: 'budget.reservation', id: permit.intentId }, { permit, state: 'reserved' });
      put(tx, { domain: 'budget.permitUse', id: permit.permitId }, { intentId: permit.intentId, permitId: permit.permitId, attemptId: round.attemptId, consumptionId: permit.consumptionId });
    });
    function save(n: number, link = route) {
      const segment: RemoteStreamSegment = { kind: 'execution.segment', origin: { tree, round, execution }, stream: 'mcpRequest', first: n, last: n,
        byteLength: 18, digest: 'b'.repeat(64), header: { ...header, sender: execution, receiver: header.sender } };
      return commit('archive', tx => archiveRemote(tx, link, segment, { ...archiveBinding(permit.binding, tree), stream: 'mcpRequest',
        first: n, last: n, bytes: 27, sha256: 'd'.repeat(64), file: 'archive/' + n }));
    }
    expect(() => save(1, { ...route, trustVersion: 0 })).toThrow();
    const tail = save(2);
    expect(tail).toMatchObject({ contiguousThrough: 0, gaps: [{ first: 1, last: 1 }] });
    expect(save(2)).toEqual(tail);
    const complete = save(1);
    expect(complete).toMatchObject({ contiguousThrough: 2, gaps: [] });
    expect(save(2)).toEqual(complete);
    expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='artifacts.remoteSegment'").get()?.n).toBe(2);
  } finally { db.close(); }
});
