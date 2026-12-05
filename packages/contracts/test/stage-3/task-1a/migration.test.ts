import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { peerOutboxKey, type PeerMailRecord } from '@rawdesk/contracts/devices';
import { scopeGrantKeys } from '@rawdesk/contracts/owner';

const migrations = new URL('../../../../sqlite-store/migrations/', import.meta.url);
const source = { deviceId: 'A', instanceId: 'a', companyId: 'studio' };
const target = { deviceId: 'B', instanceId: 'b', companyId: 'studio' };

it('upgrades an occupied v12 company and confirms only continuous receipts in each directed stream', () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const name of readdirSync(migrations).sort().filter(name => /^\d+-/.test(name) && Number(name.slice(0, 3)) <= 12)) {
      db.exec(readFileSync(new URL(name, migrations), 'utf8'));
    }
    db.exec("INSERT INTO company_state(singleton,device_id,instance_id,company_id) VALUES(1,'A','a','studio')");
    const put = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,?)');
    const grant = '{"businessId":"office","execution":{"deviceId":"A","instanceId":"a"},"credentialRef":"same","granted":true}';
    const legacyId = '["office","A","a","same"]';
    put.run('privacy.grant', legacyId, grant, 1);
    const oldMinimum = db.prepare('SELECT minimum_engine_version FROM company_state').get();
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(12);
    db.exec(readFileSync(new URL('013-peer-mail.sql', migrations), 'utf8'));
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(13);
    expect(db.prepare('SELECT minimum_engine_version FROM company_state').get()).toEqual(oldMinimum);
    const scope = { businessId: 'office', execution: { deviceId: 'A', instanceId: 'a' }, credentialRef: 'same' };
    const credential = scopeGrantKeys(scope).row;
    const browser = scopeGrantKeys({ ...scope, resourceKind: 'browserIdentity' }).row;
    const read = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
    expect(read.get(credential.domain, credential.id)?.value_json).toBe(grant);
    expect(read.get(browser.domain, browser.id)).toBeUndefined();
    put.run(browser.domain, browser.id, JSON.stringify({ ...scope, resourceKind: 'browserIdentity', granted: true }), 2);
    db.prepare("UPDATE current_rows SET version=2,value_json=json_set(value_json,'$.granted',json('false')),commit_sequence=3 WHERE domain=? AND id=?")
      .run('privacy.grant', legacyId);
    expect(JSON.parse(String(read.get(credential.domain, credential.id)?.value_json)).granted).toBe(false);
    expect(JSON.parse(String(read.get(browser.domain, browser.id)?.value_json)).granted).toBe(true);

    const record = (seq: number): PeerMailRecord => ({ source, target, sourceSequence: seq, sourceGeneration: 4,
      commandId: 'cmd-' + seq, paramsDigest: 'c'.repeat(64), sourceCommitSequence: 10 + seq });
    const status = (m: PeerMailRecord) => put.run('devices.peerOutbox', peerOutboxKey(m), JSON.stringify(m), m.sourceCommitSequence);
    status({ ...record(1), targetCommitSequence: 7 });
    status({ ...record(3), targetCommitSequence: 8 });
    status(record(2)); // Queued locally, no receiver evidence yet.
    const progress = db.prepare('SELECT last_observed, confirmed_through FROM peer_mail_watermarks');
    expect(progress.all()).toEqual([{ last_observed: 3, confirmed_through: 1 }]);
    expect(db.prepare('SELECT first_missing,last_missing FROM peer_mail_gaps').all()).toEqual([{ first_missing: 2, last_missing: 2 }]);
    expect(db.prepare('SELECT source_commit_sequence,target_commit_sequence FROM peer_mail_positions WHERE command_id=?').get('cmd-2'))
      .toEqual({ source_commit_sequence: 12, target_commit_sequence: null });
    expect(() => status({ ...record(3), commandId: 'colliding-sequence' })).toThrow(/UNIQUE/);
    db.prepare("UPDATE current_rows SET version=2, value_json=json_set(value_json,'$.targetCommitSequence',9),commit_sequence=14 WHERE domain=? AND id=?")
      .run('devices.peerOutbox', peerOutboxKey(record(2)));
    expect(progress.all()).toEqual([{ last_observed: 3, confirmed_through: 3 }]);
    expect(db.prepare('SELECT first_missing FROM peer_mail_gaps').all()).toEqual([]);
    status({ ...record(1), source: { ...source, instanceId: 'other' } });
    expect(progress.all()).toHaveLength(2);
    status({ ...record(1), target: { ...target, companyId: 'second-company' } });
    expect(progress.all()).toHaveLength(3);
    expect(db.prepare('SELECT confirmed_through FROM peer_mail_watermarks WHERE last_observed=1').all())
      .toEqual([{ confirmed_through: 0 }, { confirmed_through: 0 }]);
  } finally { db.close(); }
});
