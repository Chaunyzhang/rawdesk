import { createHash, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { afterAll, beforeEach, expect, it } from 'vitest';
import { canonicalJson } from '@rawdesk/contracts/base';
import { getValidator as accounting } from '@rawdesk/contracts/accounting/validate';
import { desktopEnrollmentBytes, ownerChallengeBytes, ownerOperationBytes,
  type ApplySettingsParams, type BudgetLimitEdit, type OwnerChallenge, type SettingsChange } from '@rawdesk/contracts/owner';
import { getValidator as owner } from '@rawdesk/contracts/owner/validate';
import { atLimit, ledgerId, readLedger } from '@rawdesk/budget/limits';
import { createBudgetPort } from '../../src/admit-round.js';
import { challengeRequest, issueOwnerChallenge, readOwnerCredentials } from '../../src/owner-authorize.js';
import { executeSettings } from '../../src/owner-settings.js';
import { executeAccountingLimit } from '../../src/pricing-ports.js';
import { worldTransactions, openWorldDatabase } from '../world-writer.js';

const source = { deviceId: 'mac', instanceId: 'test' };
const target = { ...source, worldId: 'studio' };
const caller = { source, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const ownerKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const control = { address: source, controlId: 'local-owner', publicKey: ownerKey.publicKey };
const credential = randomBytes(32);
const credentialDigest = createHash('sha256').update(credential).digest('hex');
const sig = (bytes: string | Uint8Array) => sign('sha256', Buffer.from(bytes), ownerKey.privateKey).toString('base64');
const desktop = { credential: credential.toString('hex'), endorsement: sig(desktopEnrollmentBytes(control.controlId, credentialDigest)) };
const budget = createBudgetPort();
const units = () => ({ worldCurrency: 'USD' });
const scope: BudgetLimitEdit['scope'] = { kind: 'world', scopeId: 'studio', currency: 'USD' };
const grant = { scope: 'node' as const, worldId: target.worldId, scopeId: '销售', execution: source, credentialRef: '报价', granted: true };
const limitEdit: SettingsChange = { method: 'budget.setLimit', expectedVersion: 0,
  before: { limit: { scope, limit: null } }, params: { limit: { scope, limit: 1000000 } } };
const grantEdit: SettingsChange = { method: 'privacy.setGrant', expectedVersion: 0,
  before: { grant: { ...grant, granted: false } }, params: { grant } };
// A world that never set notifications has them on, without sound.
const notice: SettingsChange = { method: 'notifications.configure', expectedVersion: 0,
  before: { enabled: true, sound: false }, params: { enabled: true, sound: true } };
// The fixed signing vector below was made for these bytes.
const vector: SettingsChange = { ...notice, before: { enabled: false, sound: false } };
const batch = (...changes: ApplySettingsParams['changes']) => ({
  protocolMajor: 1, commandId: 'save', method: 'owner.applySettings' as const, target, params: { changes },
});
let db: ReturnType<typeof openWorldDatabase> | undefined;
let resetSql = '';
let writer: ReturnType<typeof worldTransactions>;
beforeEach(() => {
  if (!db || !db.isOpen) {
    db = openWorldDatabase({ path: ':memory:', world: target });
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'world_state'")
      .all() as { name: string }[]).map(r => r.name);
    resetSql = 'BEGIN IMMEDIATE;\n' + tables.map(t => `DELETE FROM "${t}";`).join('\n') +
      '\nUPDATE world_state SET commit_sequence=0 WHERE singleton=1;\nCOMMIT;';
  } else {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.exec(resetSql);
  }
  const putOrgRow = db.prepare('INSERT INTO current_rows (domain, id, version, value_json, commit_sequence) VALUES (?, ?, 1, ?, 0)');
  putOrgRow.run('organization.world', target.worldId, JSON.stringify({
    world: target, organization: { archived: false, values: { executionScope: { scope: 'world', worldId: target.worldId }, relations: [] } },
  }));
  for (const nodeId of ['销售', 'sales']) {
    putOrgRow.run('organization.node', nodeId, JSON.stringify({
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
        values: { executionScope: { scope: 'node', worldId: target.worldId, scopeId: nodeId } } },
    }));
  }
  writer = worldTransactions(db, target);
});
afterAll(() => { db?.close(); db = undefined; });
const rows = (domain: string) => db!.prepare('SELECT value_json FROM current_rows WHERE domain=? ORDER BY id').all(domain)
  .map(row => JSON.parse(String(row.value_json)));
function signed(command: ReturnType<typeof batch>) {
  const issued = issueOwnerChallenge(writer, { ...command, commandId: 'issue', method: 'owner.challenge',
    params: challengeRequest(command, 'owner.settings:studio') }, caller, control);
  if ('error' in issued) throw Error(issued.error.location);
  const challenge = issued.result;
  return { ...command, params: { ...command.params, proof: { challenge, signature: sig(ownerChallengeBytes(challenge)) } } };
}
const submit = (command: Parameters<typeof executeSettings>[1], registered: typeof control | undefined = control) =>
  executeSettings(writer, command, caller, registered, budget, units);

it('commits three settings under one original signature and returns the committed receipt on replay', () => {
  const command = signed(batch(limitEdit, grantEdit, notice));
  expect(owner()(command)).toBe(true);
  const tampered = { ...command, params: { ...command.params, changes: [limitEdit, grantEdit,
    { ...notice, params: { enabled: true, sound: false } }] as ApplySettingsParams['changes'] } };
  expect(submit(tampered)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(rows('budget.limit')).toEqual([]);
  const receipt = submit(command);
  expect(receipt).toMatchObject({ status: 'applied', result: { versions: [1, 1, 1] } });
  expect(submit(command)).toEqual(receipt);
  expect(rows('owner.decision')).toHaveLength(1);
  expect(owner('#/definitions/OwnerDecision')(rows('owner.decision')[0])).toBe(true);
  expect(rows('privacy.grant')).toMatchObject([{ granted: true }]);
  expect(rows('notifications.settings')).toEqual([{ enabled: true, sound: true,
    events: { ownerAction: true, done: false, problems: true, system: false }, mutedRoles: [] }]);
});

it('reports the second version conflict and commits none of the three settings or the signature consumption', () => {
  const command = signed(batch(limitEdit, { ...grantEdit, expectedVersion: 1 }, notice));
  expect(submit(command)).toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'params.changes[1].expectedVersion' } });
  for (const domain of ['budget.limit', 'budget.ledger', 'privacy.grant', 'notifications.settings', 'owner.decision'])
    expect(rows(domain)).toEqual([]);
  expect(db!.prepare("SELECT 1 FROM command_receipts WHERE command_id='save'").get()).toBeUndefined();
});

it('checks the before values shown to the owner and uses the domain rule writer', () => {
  const edit: SettingsChange = { method: 'approvals.setRules', expectedVersion: 0, before: { rules: [] },
    params: { rules: [{ ruleId: 'merge', operation: 'git.merge', repository: 'studio/web', targetBranch: 'main' }] } };
  const command = signed(batch(edit, { ...notice, before: { enabled: false, sound: false } }));
  expect(submit(command)).toMatchObject({ error: { location: 'params.changes[1].before' } });
  expect(rows('approvals.rules')).toEqual([]);
  const save = batch(edit);
  const request = challengeRequest(save, 'owner.settings:studio');
  const issued = issueOwnerChallenge(writer, { ...save, commandId: 'issue-rules', method: 'owner.challenge', params: request }, caller, control);
  if ('error' in issued) throw Error(issued.error.location);
  const proof = { challenge: issued.result, signature: sig(ownerChallengeBytes(issued.result)) };
  expect(submit({ ...save, params: { ...save.params, proof } })).toMatchObject({ result: { versions: [1] } });
  expect(rows('approvals.rules')).toEqual([{ version: 1, rules: edit.params.rules }]);
});

it('accepts only the enrolled desktop credential for budget and keeps it out of world records', () => {
  const save = batch(limitEdit, notice);
  const bound = { ...save, params: { ...save.params, desktop } };
  expect(submit(save)).toMatchObject({ error: { code: 'ACCESS_DENIED', location: 'params.changes[0].proof' } });
  expect(submit({ ...bound, params: { ...bound.params, desktop: { ...desktop, credential: credentialDigest } } }))
    .toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(submit({ ...bound, params: { ...bound.params, desktop: { ...desktop, endorsement: sig('another instance') } } }))
    .toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(executeSettings(writer, bound, { ...caller, principal: 'role' }, control, budget, units)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  const sensitive = batch(grantEdit);
  expect(submit({ ...sensitive, params: { ...sensitive.params, desktop } })).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(submit(bound)).toMatchObject({ result: { versions: [1, 1] } });
  expect(rows('owner.decision')).toEqual([]);
  expect(rows('owner.challenge')).toEqual([]);
  expect(rows('owner.desktopAuthorization')).toHaveLength(1);
  const saved = db!.prepare('SELECT request_json FROM command_receipts WHERE command_id=?').get(bound.commandId);
  expect(JSON.parse(String(saved?.request_json)).params).toEqual(save.params);
  for (const field of [desktop.credential, desktop.endorsement]) {
    expect(db!.prepare("SELECT 1 FROM current_rows WHERE instr(value_json,?)>0").get(field)).toBeUndefined();
    expect(db!.prepare("SELECT 1 FROM events WHERE instr(event_json,?)>0").get(field)).toBeUndefined();
  }
});

it.each<BudgetLimitEdit['scope']>([scope, { kind: 'node', scopeId: 'sales', currency: 'USD' },
  { kind: 'accountWindow', scopeId: 'writer', windowId: 'weekly' }])('clears $kind without losing the rule version or used balance', budgetScope => {
  function save(limit: BudgetLimitEdit['limit'], expectedVersion: number) {
    const command = { protocolMajor: 1, commandId: 'limit/' + expectedVersion, target, method: 'budget.setLimit' as const,
      expectedVersion, params: { limit: { scope: budgetScope, limit } } };
    const authorized = { ...command, params: { ...command.params, desktop } };
    expect(accounting()(authorized)).toBe(true);
    return executeAccountingLimit(writer, authorized, caller, control, budget, units);
  }
  expect(save(0, 0)).toMatchObject({ status: 'applied' });
  const id = ledgerId(budgetScope);
  db!.prepare("UPDATE current_rows SET value_json=json_set(value_json,'$.used',12,'$.reserved',3,'$.notified',100) WHERE domain='budget.ledger' AND id=?").run(id);
  expect(save(budgetScope.kind === 'node' ? 'unlimited' : null, 1)).toMatchObject({ result: { version: 2 } });
  expect(rows('budget.limit')).toEqual([{ scope: budgetScope }]);
  const event = db!.prepare("SELECT event_json FROM events WHERE event_json->>'$.kind'='budget.limitChanged' ORDER BY commit_sequence DESC LIMIT 1").get();
  expect(JSON.parse(String(event?.event_json))).toMatchObject({ commandId: 'limit/1',
    data: { scope: budgetScope, previousLimit: 0, limit: null, version: 2 } });
  writer.commit({ ...batch(notice), commandId: 'inspect' }, caller, tx => {
    const value = readLedger(tx, budgetScope).value;
    expect(value).toMatchObject({ used: 12, reserved: 3, limitVersion: 2 });
    expect(value.limit).toBeUndefined();
    expect(atLimit(value)).toBe(false);
    return { commandId: 'inspect', status: 'applied', commitSequence: tx.commitSequence, result: {} };
  });
  expect(save(50, 2)).toMatchObject({ result: { version: 3 } });
});

it('accepts a local notification-only save before owner key enrollment', () => {
  expect(executeSettings(writer, batch(notice), caller, undefined, budget, units)).toMatchObject({ result: { versions: [1] } });
  expect(rows('owner.challenge')).toEqual([]);
});

it('matches the fixed UTF-8 signing vector and rejects a one-byte setting change', () => {
  const command = batch(vector);
  const bytes = '{"method":"owner.applySettings","params":{"changes":[{"before":{"enabled":false,"sound":false},"expectedVersion":0,"method":"notifications.configure","params":{"enabled":true,"sound":true}}]},"target":{"deviceId":"mac","instanceId":"test","worldId":"studio"}}';
  expect(ownerOperationBytes(command)).toBe(bytes);
  const request = challengeRequest(command, 'owner.settings:studio');
  expect(request.operationDigest).toBe('a2b18fdb075c80a44b133d318ee20396cd20ac9b282c4d46a528cb3bfae67791');
  const challenge: OwnerChallenge = { challengeId: 'n', world: target, controlId: 'o', expiresAtMs: 1700000000000, kind: 'settings', request };
  const signedBytes = ownerChallengeBytes(challenge);
  expect(createHash('sha256').update(signedBytes).digest('hex')).toBe('cc39d42e0eeabef67bf492d6e7116574a31aadf88ee7d084ee5c28b69eae1940');
  const key = '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMwzmOaILQYi9rVyFcMjnPza2Zopz\nIdIq9b50vcsfHQEoQ7Yyp7CFAuX6BKlm1PLeNMsila35TuvSr5LpfaWHyQ==\n-----END PUBLIC KEY-----';
  const signature = Buffer.from('MEQCIAOj34j6CnyrvYWb1V/7TDr0zAfrLlq1UCUHuttfPKaLAiBGT/h50toRq8SErd7Alb9w3OzP99TIetqEPh139r3mLg==', 'base64');
  expect(verify('sha256', signedBytes, key, signature)).toBe(true);
  const edited = { ...challenge, request: { ...request, settingsBytes: bytes.replace('"expectedVersion":0', '"expectedVersion":1') } };
  expect(verify('sha256', ownerChallengeBytes(edited), key, signature)).toBe(false);
});

it('rejects different budget and grant targets before issuing a challenge', () => {
  const wrongScope = { ...scope, scopeId: 'elsewhere' };
  const edits = [
    { ...limitEdit, before: { limit: { scope: wrongScope, limit: null } } },
    { ...grantEdit, before: { grant: { ...grant, resourceKind: 'browserIdentity' as const } } },
  ];
  for (const [i, edit] of edits.entries()) {
    const command = batch(notice, edit);
    expect(issueOwnerChallenge(writer, { ...command, commandId: 'issue-' + i, method: 'owner.challenge',
      params: challengeRequest(command, 'owner.settings:studio') }, caller, control)).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: 'params.changes[1]' } });
  }
  expect(rows('owner.challenge')).toEqual([]);
});

it('requires before events and muted roles when params sets them, while keeping legacy saves without either', () => {
  const events = { ownerAction: true, done: false, problems: true, system: false };
  const missingEvents: SettingsChange = { ...notice, params: { enabled: true, sound: true, events } };
  const missingMuted: SettingsChange = { ...notice, params: { enabled: true, sound: true, mutedRoles: ['editor'] } };
  for (const invalid of [missingEvents, missingMuted]) {
    expect(executeSettings(writer, batch(invalid), caller, undefined, budget, units))
      .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.changes[0].before' } });
    expect(issueOwnerChallenge(writer, { ...batch(limitEdit, invalid), commandId: 'bad-ch-' + Object.keys(invalid.params).join(','),
      method: 'owner.challenge', params: challengeRequest(batch(limitEdit, invalid), 'owner.settings:studio') }, caller, control))
      .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.changes[1]' } });
  }
  expect(rows('notifications.settings')).toEqual([]);
  expect(rows('owner.challenge')).toEqual([]);

  const mute: SettingsChange = { ...notice, before: { ...notice.before, mutedRoles: [] },
    params: { enabled: true, sound: true, mutedRoles: ['editor'] } };
  expect(executeSettings(writer, batch(mute), caller, undefined, budget, units)).toMatchObject({ result: { versions: [1] } });
  const stale: SettingsChange = { method: 'notifications.configure', expectedVersion: 1,
    before: { enabled: true, sound: true, events, mutedRoles: [] }, params: { enabled: false, sound: true } };
  expect(executeSettings(writer, { ...batch(stale), commandId: 'stale' }, caller, undefined, budget, units))
    .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'params.changes[0].before' } });
  const older: SettingsChange = { ...stale, before: { enabled: true, sound: true } };
  expect(executeSettings(writer, { ...batch(older), commandId: 'older' }, caller, undefined, budget, units))
    .toMatchObject({ result: { versions: [2] } });
  expect(rows('notifications.settings')).toEqual([{ enabled: false, sound: true, events, mutedRoles: ['editor'] }]);
});

it('attaches display names for muted roles on owner settings challenges and commits signed saves', () => {
  const workerId = '84a3c0eb-4d55-4ae3-bd9c-ca060927e855';
  const missingId = '11111111-1111-4111-8111-111111111111';
  db!.prepare('INSERT INTO current_rows (domain, id, version, value_json, commit_sequence) VALUES (?, ?, 1, ?, 0)')
    .run('organization.role', workerId, JSON.stringify({
      displayName: '临时校对',
      organization: { archived: false, values: { displayName: '临时校对', executionScope: { scope: 'world', worldId: target.worldId } } },
    }));
  const muteWorkers: SettingsChange = {
    method: 'notifications.configure', expectedVersion: 0,
    before: { enabled: true, sound: false, mutedRoles: [] },
    params: { enabled: true, sound: false, mutedRoles: [workerId, missingId] },
  };
  const command = batch(limitEdit, muteWorkers);
  const issued = issueOwnerChallenge(writer, { ...command, commandId: 'issue-roles', method: 'owner.challenge',
    params: challengeRequest(command, 'owner.settings:studio') }, caller, control);
  if ('error' in issued) throw Error(issued.error.location);
  expect(owner('#/definitions/OwnerChallenge')(issued.result)).toBe(true);
  expect(issued.result.roleNames).toEqual({ [workerId]: '临时校对' });
  const signedCmd = { ...command, params: { ...command.params,
    proof: { challenge: issued.result, signature: sig(ownerChallengeBytes(issued.result)) } } };
  expect(owner()(signedCmd)).toBe(true);
  expect(submit(signedCmd)).toMatchObject({ status: 'applied', result: { versions: [1, 1] } });
  expect(rows('notifications.settings')).toEqual([{ enabled: true, sound: false,
    events: { ownerAction: true, done: false, problems: true, system: false },
    mutedRoles: [missingId, workerId].sort() }]);
});

it('registers, replaces and removes a credential by name only, and turns its grants off when it is removed', async () => {
  const named = (valueVersion: number) => ({ credential: { worldId: target.worldId, credentialRef: '报价', valueVersion } });
  const edit = (from: number, to: number, expectedVersion: number): SettingsChange =>
    ({ method: 'privacy.setCredential', expectedVersion, before: named(from), params: named(to) });
  const turn = (granted: boolean, expectedVersion: number): SettingsChange =>
    ({ method: 'privacy.setGrant', expectedVersion, before: { grant: { ...grant, granted: !granted } }, params: { grant: { ...grant, granted } } });
  // The engine reads the grants that are on from the committed rows.
  const grantsOf = (_tx: unknown, ref: string) => rows('privacy.grant').filter(row => row.credentialRef === ref && row.granted);
  let at = 5;
  const save = (id: string, ...changes: ApplySettingsParams['changes']) => {
    const command = { ...batch(...changes), commandId: id };
    const issued = issueOwnerChallenge(writer, { ...command, commandId: 'issue-' + id, method: 'owner.challenge',
      params: challengeRequest(command, 'owner.settings:studio') }, caller, control);
    if ('error' in issued) throw Error(issued.error.location);
    const proof = { challenge: issued.result, signature: sig(ownerChallengeBytes(issued.result)) };
    return executeSettings(writer, { ...command, params: { ...command.params, proof } }, caller, control, budget, units, grantsOf, () => at);
  };
  const credentials = async () => (await readOwnerCredentials(target, { protocolMajor: 1, commandId: 'list', method: 'privacy.listCredentials',
    target, params: {} }, caller, async ({ domains }) => ({ watermark: 1, rows: db!.prepare(`SELECT domain, id, version, value_json
      FROM current_rows WHERE domain IN (${domains.map(() => '?').join(',')})`).all(...domains).map(row => ({
      ref: { domain: String(row.domain), id: String(row.id) }, row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) } })) }))).credentials;

  expect(executeSettings(writer, batch(edit(0, 1, 0)), caller, control, budget, units, grantsOf))
    .toMatchObject({ error: { code: 'ACCESS_DENIED', location: 'params.changes[0].proof' } });
  expect(save('register', edit(0, 1, 0), turn(true, 0))).toMatchObject({ status: 'applied', result: { versions: [1, 1] } });
  expect(rows('privacy.credential')).toEqual([{ credentialRef: '报价', valueVersion: 1, registeredAtMs: 5, updatedAtMs: 5 }]);
  expect(await credentials()).toEqual([{ credentialRef: '报价', version: 1, valueVersion: 1, registeredAtMs: 5, updatedAtMs: 5,
    grants: [{ grant, version: 1 }] }]);
  expect(save('skip', edit(1, 3, 1))).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.changes[0].credential.valueVersion' } });
  expect(save('stale', edit(0, 2, 1))).toMatchObject({ error: { location: 'params.changes[0].before' } });
  at = 9;
  expect(save('replace', edit(1, 2, 1))).toMatchObject({ result: { versions: [2] } });
  expect(rows('privacy.credential')).toEqual([{ credentialRef: '报价', valueVersion: 2, registeredAtMs: 5, updatedAtMs: 9 }]);
  // The listed version is the row version the next save expects.
  expect((await credentials())[0]).toMatchObject({ version: 2, valueVersion: 2 });
  expect(save('remove', edit(2, 0, 2))).toMatchObject({ result: { versions: [3] } });
  expect(rows('privacy.grant')).toMatchObject([{ credentialRef: '报价', granted: false }]);
  expect(await credentials()).toEqual([]);
  expect(save('again', edit(0, 0, 3))).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.changes[0].credential.valueVersion' } });
  // A grant turned on earlier in the same save is turned off with the credential.
  expect(save('one-save', edit(0, 1, 3), turn(true, 2), edit(1, 0, 4))).toMatchObject({ result: { versions: [4, 3, 5] } });
  expect(rows('privacy.grant')).toMatchObject([{ credentialRef: '报价', granted: false }]);
  expect(rows('privacy.credential')).toMatchObject([{ valueVersion: 0 }]);
});
