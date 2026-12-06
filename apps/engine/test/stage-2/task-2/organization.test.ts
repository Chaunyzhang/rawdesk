import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { operations as baseOperations, type CommandError, type Receipt, type TargetAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as validateBase } from '@rawdesk/contracts/base/validate';
import type { OrganizationRelation, OrganizationSubject, RevisionSummary, WorkspaceRoots } from '@rawdesk/contracts/organization';
import { operations as organizationOperations } from '@rawdesk/contracts/organization/operations';
import { getValidator as validateOrganization } from '@rawdesk/contracts/organization/validate';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { Assignment, Delivery, Worker } from '@rawdesk/contracts/work';
import { execute } from '@rawdesk/command-runtime/execute';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { organizationHandlers, organizationReadPort, organizationRevisionReaders } from '@rawdesk/command-runtime/organization-commands';
import type { AuthenticatedCaller, DomainChanges, RowRef } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, registerSessionToken, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { readAssignment } from '@rawdesk/assignments/work';
import { assignOccupant, type OccupantSettings } from '@rawdesk/occupancy/attempt';
import { applyPreset, companyAddressFor, type CompanyPreset, type PresetRole } from '@rawdesk/organization/preset';
import { organizationObject, roleRelations } from '@rawdesk/organization/relations';
import { businessWorkspace, canAppointRole, hasRole } from '@rawdesk/organization/workers';
import { openCompanyDatabase, watermark } from '@rawdesk/sqlite-store/company-db';
import { startCompanyReader } from '@rawdesk/sqlite-store/read-worker';
import { companyTransactions, startCompanyWriter } from '@rawdesk/sqlite-store/writer';

const instance = { deviceId: 'host', instanceId: 'proof' };
const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const workspace = { ownerDeviceId: instance.deviceId, rootId: 'work', relativePath: '.' };
const readPreset = <T>(path: string): T => JSON.parse(readFileSync(new URL(path, new URL(
  '../../../../../presets/default/', import.meta.url)), 'utf8'));
const defaultPreset = readPreset<CompanyPreset>('company.json');
const presets = [
  { preset: defaultPreset, legacy: true },
  { preset: { ...defaultPreset, id: 'flat', roles: ['editor', 'reviewer'], relations: [] }, legacy: false },
];
function makeRequest<M extends string, T extends TargetAddress, P extends object>(
  method: M, target: T, commandId: string, params: P, expectedVersion?: number,
) {
  return {
    protocolMajor: 1, method, target, commandId, params, ...(expectedVersion === undefined ? {} : { expectedVersion }),
  };
}
const roleSubject = (id: string) => ({ kind: 'role' as const, id });
const workerEntry = new URL('../../../target/test/stage-2/task-2/organization-writer.js', import.meta.url);

type Mutation = keyof ReturnType<typeof organizationHandlers>;

function occupantSettings(businessId: string): OccupantSettings {
  return { businessId, execution: instance, sessionId: 'proof-occupant', accountConfigVersion: '1', accountRef: 'account',
    accountWindowIds: [], driverVersion: '1', grantVersion: 0, model: 'proof-model', relationVersion: 1,
    ruleVersion: 1, settingsVersion: '1' };
}

function success(receipt: Receipt) {
  assert.equal(receipt.status, 'applied', JSON.stringify(receipt));
  assert.ok(!('error' in receipt));
  return receipt.result;
}

function failure(receipt: Receipt) {
  assert.ok('error' in receipt, JSON.stringify(receipt));
  return receipt.error;
}

for (const { preset, legacy } of presets) {
  it(`preserves organization revisions, work and mail for the ${preset.id} organization`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'organization-proof-'));
    try {
      const definitions = legacy ? preset.roles.map(id => readPreset<PresetRole>('roles/' + id + '.json')) :
        preset.roles.map(key => ({ key, displayName: key, responsibility: key, scope: 'company',
          contextHint: '按需要工作。', escalationHint: '', permissionTags: [], terminal: false }));
      const create = makeRequest('organization.create', instance, 'company-' + preset.id, { presetId: preset.id, workspace });
      const company = companyAddressFor(create, owner);
      const companySubject = { kind: 'company' as const, id: company.companyId };
      const companyScope = { scope: 'company' as const, companyId: company.companyId };
      const businessScope = { scope: 'business' as const, companyId: company.companyId, businessId: preset.businessKey };
      const role = (id: string) => ({ ...company, roleId: id });
      const dbOptions = { company, path: join(directory, preset.id + '.sqlite'), testSkipFullfsync: true as const };
      const db = openCompanyDatabase(dbOptions);
      try {
        const writer = companyTransactions(db, company, checkSessionWrite);
        const reader = { company, get commitSequence() { return watermark(db); }, findReceipt: () => undefined,
          readRow({ domain, id }: RowRef) {
          const result = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
          return result && { version: Number(result.version), value: JSON.parse(String(result.value_json)) as Record<string, unknown> };
        } };
        const privateWrite = (changes: DomainChanges) => writer.commit(makeRequest('proof.seed', company, 'seed', {}), owner, tx => {
          tx.apply(changes);
          return { status: 'applied', commandId: 'seed', commitSequence: tx.commitSequence, result: {} };
        });
        const handlers = organizationHandlers(preset, definitions);
        const run = (request: WireCommandEnvelope & { method: Mutation }, caller = owner) => {
          const check = request.method === 'organization.create' ? validateBase() : validateOrganization();
          assert.ok(check(request), JSON.stringify(check.errors));
          return execute(writer, request, caller, handlers[request.method]);
        };
        const revisions = (subject: OrganizationSubject) => organizationRevisionReaders['revisions.list'](reader,
          makeRequest('revisions.list', company, 'list', { subject }), owner, watermark(db), 1);
        const revision = (subject: OrganizationSubject, version: number) => {
          const row = organizationRevisionReaders['revisions.read'](reader,
            makeRequest('revisions.read', company, 'revision', { subject, version }), owner);
          const check = validateOrganization(organizationOperations['revisions.read'].result);
          assert.ok(check(row), JSON.stringify(check.errors));
          return row;
        };
        const read = (domain: string, id: string) => reader.readRow({ domain, id })?.value;
        const count = (domain: string) => db.prepare('SELECT count(*) AS n FROM current_rows WHERE domain=?').get(domain)?.n;
        if (legacy) {
          const seeded = applyPreset(create, owner, preset, definitions).changes;
          // The deployed legacy row has only the old fields and separate edge rows.
          const companyRow = seeded.rows.find(row => row.ref.domain === 'organization.company')!;
          delete companyRow.next.value.organization;
          delete companyRow.next.value.office;
          privateWrite(seeded);
          assert.deepEqual(revisions(companySubject).revisions, []);
        } else {
          assert.ok(validateBase(baseOperations['organization.create'].result)(success(run(create))));
          const itemCount = count('owner-inbox.item');
          assert.equal(run(create).status, 'applied');
          assert.equal(count('owner-inbox.item'), itemCount);
          assert.equal(revision(companySubject, 1).state.values.relations!.length, 0);
        }
        assert.equal(organizationReadPort.relations(reader, companySubject)!.value.length, legacy ? 3 : 0);
        assert.deepEqual(organizationReadPort.office(reader)!.value, workspace);
        assert.deepEqual(organizationReadPort.roots(reader, businessScope)!.value.preferredRoot, workspace);

        const lead = role(preset.roles[0]!);
        const session = { role: lead, execution: instance, businessId: preset.businessKey, sessionId: 'chat',
          tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 }, occupancyGeneration: 1 };
        const tokenDigest = 'a'.repeat(64);
        const leadCaller = sessionCaller({ ...session, tokenDigest, revoked: false });
        privateWrite(registerSessionToken(session, tokenDigest));
        assert.equal(failure(run(create, leadCaller)).code, 'ACCESS_DENIED');
        const subject = roleSubject('assistant');
        const add = makeRequest('organization.create', company, 'add-role',
          { ...subject, displayName: '助手', executionScope: legacy ? businessScope : companyScope }, 0);
        const wrongCompany = { ...leadCaller, session: { ...leadCaller.session, role: { ...lead, companyId: 'foreign' } } };
        assert.equal(failure(run(add, wrongCompany)).code, 'ACCESS_DENIED');
        assert.equal(read('organization.role', subject.id), undefined);
        const project = { kind: 'node' as const, id: 'campaign' };
        const projectScope = { ...businessScope, businessId: project.id };
        assert.equal(success(run(makeRequest('organization.create', company, 'add-node',
          { ...project, displayName: '项目', executionScope: projectScope }, 0), leadCaller)).version, 1);
        assert.equal(revision(project, 1).state.values.executionScope!.businessId, project.id);
        assert.equal(success(run(add, leadCaller)).version, 1);
        assert.ok((read('organization.company', company.companyId)!.roleIds as string[]).includes(subject.id));

        const edges: OrganizationRelation[] = ['group-a', 'group-b'].map((relationId, index) => ({ relationId, kind: 'collaborates',
          from: roleSubject(preset.roles[index]!), to: subject, responsibility: index === 0 ? '写稿' : '验证' }));
        const update = makeRequest('organization.update', company, 'add-edges', { subject, changes: { relations: edges } }, 1);
        const conflict = makeRequest('organization.update', company, 'other-edit', { subject, changes: { displayName: '其他编辑' } }, 1);
        // Queue both writes before receiving either reply from the company writer.
        const thread = startCompanyWriter({ ...dbOptions, preset, definitions }, workerEntry);
        const [won, lost] = await Promise.all([thread.request({ command: update, caller: leadCaller }),
          thread.request({ command: conflict, caller: owner })]).finally(() => thread.close());
        const change = success(won) as RevisionSummary;
        assert.equal(failure(lost).code, 'WRITE_CONFLICT');
        assert.deepEqual(organizationReadPort.relations(reader, subject)!.value, edges);
        const fromGroups = roleRelations(organizationReadPort.relations(reader, subject)!.value, subject.id);
        for (const edge of edges) assert.equal(fromGroups.find(item => item.relationId === edge.relationId)?.responsibility, edge.responsibility);
        const items = count('owner-inbox.item');
        assert.deepEqual(run(update, leadCaller), won);
        assert.equal(count('owner-inbox.item'), items);
        const notice = read('owner-inbox.item', change.itemId) as InboxItem;
        assert.match(notice.body, /组织关系。请查看这项变更。$/);
        assert.equal(notice.status, 'open');
        assert.equal(notice.sourceRole.roleId, lead.roleId);
        assert.equal(notice.conversationId, 'owner/' + lead.roleId);
        assert.equal(revision(subject, 2).summary.previousVersion, 1);

        const skill = { packageId: 'review', version: '1' };
        const config = { name: '精审', harness: 'codex', model: 'proof-model', reasoningEffort: 'high', roleDescription: '审稿' };
        const settings = { soul: '身份原文', prompt: '执行提示', configurations: [config], selectedConfiguration: config.name, skills: [skill] };
        const revise = makeRequest('organization.reviseSettings', company, 'settings', { subject, settings }, 2);
        assert.equal(failure(run(revise)).location, 'params.settings.skills');
        privateWrite({ rows: [{ ref: { domain: 'extensions.skillVersion', id: JSON.stringify([skill.packageId, skill.version]) },
          next: { version: 1, value: { ...skill, digest: 'f'.repeat(64), installedPath: 'skills/review/1',
            source: workspace, roleIds: [], name: '审稿', purpose: '人工校验' } } }] });
        assert.equal(success(run(revise)).version, 3);
        assert.deepEqual(organizationReadPort.settings(reader, role(subject.id), legacy ? businessScope : companyScope),
          { version: 3, value: settings });
        const settings2 = makeRequest('organization.reviseSettings', company, 'prompt-edit', { subject, settings: { prompt: '新提示' } }, 3);
        assert.equal(success(run(settings2)).version, 4);
        assert.deepEqual(revision(subject, 4).state.settings, { prompt: '新提示' });
        const restoreSettings = makeRequest('organization.reviseSettings', company, 'restore-settings', { subject, restoreVersion: 3 }, 4);
        assert.equal(success(run(restoreSettings)).restoredFrom, 3);
        assert.deepEqual(revision(subject, 5).state.settings, settings);
        const restoreShape = makeRequest('organization.update', company, 'restore-shape', { subject, restoreVersion: 1 }, 5);
        assert.equal(success(run(restoreShape)).version, 6);
        assert.equal(revision(subject, 6).state.settingsVersion, 5);
        assert.deepEqual(revision(subject, 2).state.values.relations, edges);
        assert.deepEqual(organizationReadPort.relations(reader, subject)!.value, []);

        const ops = assignmentHandlers({ settingsFor() { throw Error('unexpected appointment'); }, sessions: { revoke: () => ({}) }, artifacts: { registered: () => undefined } });
        const dispatch = makeRequest('assignments.dispatch', lead, 'dispatch',
          { offeredTo: role(subject.id), workspace, messageId: 'offer', conversationId: 'proof-chat', body: '旧的派单' });
        const assigned = success(execute(writer, dispatch, owner, ops[dispatch.method])).assignment as Assignment;
        privateWrite(assignOccupant(reader, role(subject.id), occupantSettings(preset.businessKey), 0));
        const delivered = success(execute(writer, makeRequest('assignments.deliver', role(subject.id), 'deliver',
          { assignmentId: assigned.assignmentId, messageId: 'delivery', artifacts: [], body: '交货原文' }),
        owner, ops['assignments.deliver'])) as Delivery;
        const originalOffer = read('conversations.message', 'offer');
        const originalDelivery = read('assignments.delivery', delivered.deliveryId);
        const originalWork = readAssignment(reader, assigned.assignmentId);
        // A pre-existing ledger row shares the role's stable ID and historical business.
        const ledger = { businessId: 'business', roleId: subject.id, amount: 37 };
        privateWrite({ rows: [{ ref: { domain: 'budget.ledger', id: 'historic' }, next: { version: 1, value: ledger } }] });

        const archive = makeRequest('organization.archive', company, 'archive', { subject }, 6);
        assert.equal(success(run(archive)).version, 7);
        assert.equal(revision(subject, 7).state.archived, true);
        assert.ok(hasRole(reader, role(subject.id)));
        assert.equal(canAppointRole(reader, role(subject.id)), false);
        const newOffer = { ...dispatch, commandId: 'new-offer', params: { ...dispatch.params, messageId: 'new-offer' } };
        assert.equal(failure(execute(writer, newOffer, owner, ops['assignments.dispatch'])).code, 'INVALID_ARGUMENT');
        assert.equal(read('conversations.message', 'new-offer'), undefined);
        assert.deepEqual(read('conversations.message', 'offer'), originalOffer);
        assert.deepEqual(read('assignments.delivery', delivered.deliveryId), originalDelivery);
        assert.deepEqual(readAssignment(reader, assigned.assignmentId), originalWork);
        assert.deepEqual(read('budget.ledger', 'historic'), ledger);
        const legacyReader = startCompanyReader(dbOptions);
        const oldMailbox = await legacyReader.request({ mailbox: { roleId: subject.id, conversationId: 'proof-chat', after: 0 } })
          .finally(() => legacyReader.close());
        assert.ok(oldMailbox.rows.some(row => row.ref.domain === 'conversations.message' && row.ref.id === 'offer'));
        assert.equal(success(run(makeRequest('organization.update', company, 'restore-role', { subject, restoreVersion: 6 }, 7))).version, 8);
        assert.ok(canAppointRole(reader, role(subject.id)));

        const second = { ...workspace, rootId: 'second' };
        const third = { ...workspace, rootId: 'repo' };
        const node = { kind: 'node' as const, id: preset.businessKey };
        const roots: WorkspaceRoots = { preferredRoot: second, roots: [{ kind: 'folder', workspace }, { kind: 'folder', workspace: second },
          { kind: 'repository', workspace: third }] };
        const officeEdit = makeRequest('organization.update', company, 'office', { subject: companySubject, changes: { office: third } }, 1);
        assert.equal(success(run(officeEdit)).version, 2);
        if (legacy) assert.equal(revision(companySubject, 1).summary.changedFields.length, 0);
        assert.deepEqual(revision(companySubject, 1).state.values.office, workspace);
        assert.deepEqual(organizationReadPort.office(reader)!.value, third);
        assert.equal(success(run(makeRequest('organization.update', company, 'multi-root', { subject: node, changes: { roots } }, 1))).version, 2);
        assert.deepEqual(businessWorkspace(reader, node.id), second);
        assert.deepEqual(organizationReadPort.roots(reader, businessScope)!.value, roots);
        assert.equal(success(run(makeRequest('organization.reviseSettings', company, 'rule', { subject: node, settings: { businessRules: '业务规则' } }, 2))).version, 3);
        assert.equal(revision(node, 3).state.settings!.businessRules, '业务规则');
        assert.equal(success(run(makeRequest('organization.update', company, 'old-root', { subject: node, restoreVersion: 1 }, 3))).version, 4);
        assert.deepEqual(businessWorkspace(reader, node.id), workspace);
        assert.equal(organizationObject(reader, node)!.settingsVersion, 3);
        assert.deepEqual(revisions(subject).revisions.map(({ version }) => version), [8, 7, 6, 5, 4, 3, 2, 1]);
      } finally {
        db.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);
}

function withDefaultCompany(use: (fixture: ReturnType<typeof organizationFixture>) => void, { inMemory = false } = {}) {
  const directory = inMemory ? undefined : mkdtempSync(join(tmpdir(), 'task-2-organization-'));
  try {
    const fixture = organizationFixture(directory ? join(directory, 'company.sqlite') : ':memory:');
    try {
      use(fixture);
    } finally {
      fixture.db.close();
    }
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}

function organizationFixture(path: string) {
  const definitions = defaultPreset.roles.map(id => readPreset<PresetRole>('roles/' + id + '.json'));
  const start = makeRequest('organization.create', instance, 'create-default', { presetId: defaultPreset.id, workspace });
  const company = companyAddressFor(start, owner);
  const db = openCompanyDatabase({ company, path, testSkipFullfsync: true });
  const tx = companyTransactions(db, company);
  const handlers = organizationHandlers(defaultPreset, definitions);
  const readRow = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const reader = { company, readRow({ domain, id }: RowRef) {
    const row = readRow.get(domain, id);
    return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) as Record<string, unknown> };
  } };
  function run(request: WireCommandEnvelope & { method: Mutation }) {
    return execute(tx, request, owner, handlers[request.method]);
  }
  function seed(changes: DomainChanges) {
    tx.commit(makeRequest('test.seed', company, 'seed', {}), owner, write => {
      write.apply(changes);
      return { commandId: 'seed', status: 'applied', result: {}, commitSequence: write.commitSequence };
    });
  }
  function revision(subject: OrganizationSubject, version: number) {
    return organizationRevisionReaders['revisions.read'](reader, makeRequest('revisions.read', company, 'read',
      { subject, version }), owner);
  }
  return { db, tx, run, seed, revision, reader, start, company,
    role: (id: string) => ({ ...company, roleId: id }),
    companySubject: { kind: 'company' as const, id: company.companyId },
    nodeSubject: { kind: 'node' as const, id: defaultPreset.businessKey },
    businessScope: { scope: 'business' as const, companyId: company.companyId, businessId: defaultPreset.businessKey },
    notice(result: Record<string, unknown>) {
      return (reader.readRow({ domain: 'owner-inbox.item', id: String(result.itemId) })!.value as InboxItem).body;
    },
  };
}

it('1. creates the default company with initial revisions and preserves credential grants when tags change', () => {
  withDefaultCompany(({ db, run, seed, revision, start, company, companySubject, nodeSubject, businessScope, reader }) => {
    const created = success(run(start));
    assert.ok(validateBase(baseOperations['organization.create'].result)(created));
    assert.deepEqual(revision(companySubject, 1).state.values.relations?.map(edge => [edge.from.id, edge.to.id]),
      [['ceo', 'leader'], ['leader', 'pm'], ['pm', 'worker']]);
    const initialItem = revision(companySubject, 1).summary.itemId;
    assert.equal(revision(nodeSubject, 1).summary.itemId, initialItem);
    for (const id of defaultPreset.roles) {
      const state = revision(roleSubject(id), 1);
      assert.equal(state.summary.itemId, initialItem);
      assert.match(state.state.settings!.prompt!, /子代理/);
    }
    assert.equal(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='owner-inbox.item'").get()?.n, 1);
    const notice = reader.readRow({ domain: 'owner-inbox.item', id: initialItem })?.value;
    assert.equal(notice?.body, '公司建好了，包含 1 个业务和 4 个岗位（RAW、Leader、PM、Worker）。无需你处理。');
    assert.equal(notice.status, 'resolved');

    const ref = { domain: 'privacy.grant', id: 'existing-grant' };
    const grant = { businessId: businessScope.businessId, execution: instance, credentialRef: 'credential', granted: false };
    seed({ rows: [{ ref, expectedVersion: 0, next: { version: 1, value: grant } }] });
    const subject = roleSubject('pm');
    const result = success(run(makeRequest('organization.update', company, 'tags', { subject,
      changes: { permissionTags: ['credential', 'read-direct-report-chat'] } }, 1)));
    assert.deepEqual(result.changedFields, ['permissionTags']);
    assert.deepEqual(revision(subject, 2).state.values.permissionTags, ['credential', 'read-direct-report-chat']);
    assert.deepEqual(reader.readRow(ref), { value: grant, version: 1 });
    assert.equal(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='privacy.grant'").get()?.n, 1);
  });
});

it('1. allows any authenticated role in the company to page and read revisions and rejects foreign roles', () => {
  withDefaultCompany(({ db, run, reader, start, company, role }) => {
    success(run(start));
    const subject = roleSubject('worker');
    for (let version = 1; version <= 21; version++) {
      success(run(makeRequest('organization.update', company, 'rename-' + version, { subject,
        changes: { displayName: 'Worker ' + version } }, version)));
    }
    const caller = sessionCaller({ role: role('ceo'), execution: instance, businessId: defaultPreset.businessKey,
      sessionId: 'ceo-chat', tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 },
      occupancyGeneration: 1, tokenDigest: 'a'.repeat(64), revoked: false });
    const foreign = sessionCaller({ ...caller.session, role: { ...caller.session.role, companyId: 'foreign' } });
    const list = makeRequest('revisions.list', company, 'list', { subject });
    const first = organizationRevisionReaders['revisions.list'](reader, list, caller, watermark(db), 1);
    assert.deepEqual(first.revisions.map(row => row.version), Array.from({ length: 20 }, (_, index) => 22 - index));
    assert.equal(first.position.complete, false);
    assert.ok(first.position.nextCursor);
    success(run(makeRequest('organization.update', company, 'rename-later', { subject,
      changes: { displayName: 'Worker later' } }, 22)));
    const second = organizationRevisionReaders['revisions.list'](reader,
      { ...list, params: { subject, cursor: first.position.nextCursor } }, caller, watermark(db), 1);
    assert.deepEqual(second.revisions.map(row => row.version), [2, 1]);
    assert.equal(second.position.complete, true);
    assert.equal(second.position.nextCursor, undefined);
    const read = makeRequest('revisions.read', company, 'read', { subject, version: 1 });
    assert.equal(organizationRevisionReaders['revisions.read'](reader, read, caller).state.values.displayName, 'Worker');
    const denied = (reason: unknown) => (reason as { error: CommandError }).error.code === 'ACCESS_DENIED';
    assert.throws(() => organizationRevisionReaders['revisions.read'](reader, read, foreign), denied);
    assert.throws(() => organizationRevisionReaders['revisions.list'](reader, list, foreign, watermark(db), 1), denied);
    assert.throws(() => organizationRevisionReaders['revisions.list'](reader, { ...list, params: { subject, cursor: 'wrong' } },
      caller, watermark(db), 1), (reason: unknown) => {
      const { code, location } = (reason as { error: CommandError }).error;
      return code === 'INVALID_ARGUMENT' && location === 'params.cursor';
    });
  }, { inMemory: true });
});

const workerCommands = assignmentHandlers({
  settingsFor: (_tx, worker) => occupantSettings(worker.businessId),
  sessions: { revoke: () => ({}) },
  artifacts: { registered: () => undefined },
});

function spawn(fixture: ReturnType<typeof organizationFixture>, parentId: string, presetRoleKey: string, commandId: string) {
  return execute(fixture.tx, makeRequest('organization.spawnWorker', fixture.role(parentId), commandId,
    { presetRoleKey, displayName: '临时执行岗' }), owner, workerCommands['organization.spawnWorker']);
}

it('2. projects closed Workers as archived for both stored formats and keeps their historical revisions intact', () => {
  withDefaultCompany(fixture => {
    const { db, tx, run, revision, start, company, reader } = fixture;
    success(run(start));
    for (const legacy of [false, true]) {
      const worker = success(spawn(fixture, 'pm', 'worker', 'spawn-' + legacy)) as Worker;
      const subject = roleSubject(worker.role.roleId);
      if (legacy) {
        const row = reader.readRow({ domain: 'organization.role', id: subject.id })!;
        delete row.value.organization;
        delete row.value.archived;
        db.prepare("UPDATE current_rows SET value_json=? WHERE domain='organization.role' AND id=?")
          .run(JSON.stringify(row.value), subject.id);
      } else {
        // This edit captures a persisted active revision before the runtime closes the Worker.
        success(run(makeRequest('organization.update', company, 'rename-active', { subject, changes: { displayName: '活跃执行岗' } }, 1)));
      }
      const relation = organizationObject(reader, subject)!.values.relations;
      assert.deepEqual(relation, [{ relationId: JSON.stringify(['supervises', 'pm', subject.id]), kind: 'supervises',
        from: roleSubject('pm'), to: subject }]);
      assert.equal(organizationObject(reader, subject)!.archived, false);
      assert.ok(canAppointRole(reader, worker.role));
      const closed = execute(tx, makeRequest('occupancy.close', worker.role, 'close-' + legacy,
        { occupancyGeneration: 1 }, 1), owner, workerCommands['occupancy.close']);
      assert.equal(success(closed).archived, true);
      assert.equal(organizationObject(reader, subject)!.archived, true);
      assert.deepEqual(organizationObject(reader, subject)!.values.relations, relation);
      assert.equal(canAppointRole(reader, worker.role), false);
      assert.equal(hasRole(reader, worker.role), true);
      const currentVersion = legacy ? 1 : 2;
      if (!legacy) assert.equal(revision(subject, currentVersion).state.archived, false);
      const restore = makeRequest('organization.update', company, 'restore-closed-' + legacy, { subject, restoreVersion: 1 }, currentVersion);
      const before = watermark(db);
      const error = failure(run(restore));
      assert.equal(error.code, 'INVALID_ARGUMENT');
      assert.equal(error.location, 'params.restoreVersion.archived');
      assert.equal(watermark(db), before);
      assert.equal(organizationObject(reader, subject)!.version, currentVersion);
      assert.equal(organizationObject(reader, subject)!.archived, true);
      assert.equal(canAppointRole(reader, worker.role), false);
    }
  });
});

it('3. spawns Workers with a consistent business scope and rejects withdrawn templates and parents', () => {
  withDefaultCompany(fixture => {
    const { db, run, start, reader, company, businessScope } = fixture;
    success(run(start));
    success(run(makeRequest('organization.create', company, 'new-company-role', { ...roleSubject('assistant'),
      displayName: '助手', executionScope: { scope: 'company', companyId: company.companyId } }, 0)));
    for (const [template, scope] of [['worker', 'worker'], ['ceo', 'business'], ['assistant', 'business']] as const) {
      const worker = success(spawn(fixture, 'pm', template, 'spawn-' + template)) as Worker;
      const seat = reader.readRow({ domain: 'organization.role', id: worker.role.roleId })!.value;
      assert.equal(seat.scope, scope);
      assert.equal(seat.businessId, businessScope.businessId);
      assert.deepEqual(organizationObject(reader, roleSubject(worker.role.roleId))!.values.executionScope, businessScope);
    }
    success(run(makeRequest('organization.archive', company, 'archive-template', { subject: roleSubject('worker') }, 1)));
    const before = db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='organization.worker'").get()?.n;
    assert.equal(failure(spawn(fixture, 'pm', 'worker', 'blocked-template')).location, 'params.presetRoleKey');
    success(run(makeRequest('organization.archive', company, 'archive-parent', { subject: roleSubject('pm') }, 1)));
    assert.equal(failure(spawn(fixture, 'pm', 'assistant', 'blocked-parent')).location, 'target.roleId');
    assert.equal(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='organization.worker'").get()?.n, before);
  });
});

it('4. summarizes owner changes in a resolved item and links to the complete revisions', () => {
  withDefaultCompany(({ db, run, notice, start, company, companySubject, nodeSubject, revision, reader }) => {
    success(run(start));
    const subject = roleSubject('worker');
    const retained: OrganizationRelation = { relationId: 'editing', kind: 'collaborates',
      from: roleSubject('pm'), to: subject, responsibility: '旧职责' };
    const removed = { ...retained, relationId: 'removed' };
    const added = { ...retained, relationId: 'added', responsibility: '新关系' };
    const relations = { subject, changes: { relations: [retained, removed] } };
    success(run(makeRequest('organization.update', company, 'relations-start', relations, 1)));
    const updated = [{ ...retained, responsibility: '新职责' }, added];
    const edit = success(run(makeRequest('organization.update', company, 'relations-edit', { subject,
      changes: { relations: updated, displayName: '审稿员' } }, 2)));
    assert.equal(notice(edit), '将岗位「Worker」改名为「审稿员」，并更新了组织关系。无需你处理。');
    const item = reader.readRow({ domain: 'owner-inbox.item', id: String(edit.itemId) })?.value;
    assert.equal(item?.status, 'resolved');
    const event = db.prepare('SELECT event_json FROM events WHERE event_id=?').get(String(item.sourceId));
    assert.deepEqual(JSON.parse(String(event?.event_json)).data.revisions, [edit]);
    assert.equal(revision(subject, 3).summary.author.kind, 'owner');
    assert.deepEqual(revision(subject, 2).state.values.relations, [retained, removed]);
    assert.deepEqual(revision(subject, 3).state.values.relations, updated);
    const second = { ...workspace, rootId: 'second', relativePath: 'drafts' };
    const office = notice(success(run(makeRequest('organization.update', company, 'office', { subject: companySubject,
      changes: { office: second } }, 1))));
    assert.equal(office, '更新了公司的办公室。无需你处理。');
    assert.deepEqual(revision(companySubject, 2).state.values.office, second);
    const roots = { preferredRoot: second, roots: [{ kind: 'folder', workspace: second }] };
    const rootChange = notice(success(run(makeRequest('organization.update', company, 'roots', { subject: nodeSubject,
      changes: { roots } }, 1))));
    assert.equal(rootChange, '更新了组织单元的工作目录。无需你处理。');
    assert.deepEqual(revision(nodeSubject, 2).state.values.roots, roots);
    const archived = notice(success(run(makeRequest('organization.archive', company, 'archive', { subject }, 3))));
    assert.equal(archived, '撤回了岗位「审稿员」。无需你处理。');
    assert.equal(revision(subject, 4).state.archived, true);
    const restored = notice(success(run(makeRequest('organization.update', company, 'restore', { subject, restoreVersion: 3 }, 4))));
    assert.equal(restored, '恢复了岗位「审稿员」。无需你处理。');
    assert.equal(revision(subject, 5).state.archived, false);
  });
});

it('5. accepts defaultRoot only on roles and retains it as a role revision', () => {
  withDefaultCompany(({ db, run, revision, start, company, companySubject, nodeSubject }) => {
    success(run(start));
    const changes = { defaultRoot: { ...workspace, rootId: 'role-default' } };
    const before = watermark(db);
    for (const subject of [companySubject, nodeSubject]) {
      const error = failure(run(makeRequest('organization.update', company, 'invalid-root-' + subject.kind, { subject, changes }, 1)));
      assert.equal(error.code, 'INVALID_ARGUMENT');
      assert.equal(error.location, 'params.changes.defaultRoot');
    }
    assert.equal(watermark(db), before);
    const subject = roleSubject('pm');
    assert.equal(success(run(makeRequest('organization.update', company, 'role-root', { subject, changes }, 1))).version, 2);
    assert.deepEqual(revision(subject, 2).state.values.defaultRoot, changes.defaultRoot);
  });
});

it('6. rejects an empty preset before committing any company rows, revisions or inbox items', () => {
  withDefaultCompany(({ db, tx, start }) => {
    const handler = organizationHandlers({ ...defaultPreset, roles: [], relations: [] }, [])['organization.create'];
    const error = failure(execute(tx, start, owner, handler));
    assert.equal(error.code, 'INVALID_ARGUMENT');
    assert.equal(error.location, 'preset.roles');
    assert.equal(watermark(db), 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM current_rows').get()?.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM command_receipts').get()?.n, 0);
  });
});

it('7. points restore failures at the historical revision field and leaves the current version in place', () => {
  withDefaultCompany(({ db, run, seed, revision, start, company, companySubject }) => {
    success(run(start));
    const current = revision(companySubject, 1);
    const old = { ...current, state: { ...current.state, values: { ...current.state.values, defaultRoot: workspace } } };
    seed({ rows: [{ ref: { domain: 'organization.revision', id: JSON.stringify(['company', company.companyId, 1]) },
      next: { version: 1, value: old } }] });
    const error = failure(run(makeRequest('organization.update', company, 'restore-old-root',
      { subject: companySubject, restoreVersion: 1 }, 1)));
    assert.equal(error.code, 'INVALID_ARGUMENT');
    assert.equal(error.location, 'params.restoreVersion.defaultRoot');

    const subject = roleSubject('pm');
    const skill = { packageId: 'removed', version: '1' };
    const skillId = JSON.stringify([skill.packageId, skill.version]);
    seed({ rows: [{ ref: { domain: 'extensions.skillVersion', id: skillId }, next: { version: 1, value: skill } }] });
    success(run(makeRequest('organization.reviseSettings', company, 'save-skill', { subject, settings: { skills: [skill] } }, 1)));
    success(run(makeRequest('organization.reviseSettings', company, 'remove-skill', { subject, settings: { prompt: '当前设定' } }, 2)));
    db.prepare("DELETE FROM current_rows WHERE domain='extensions.skillVersion' AND id=?").run(skillId);
    const before = watermark(db);
    const restore = failure(run(makeRequest('organization.reviseSettings', company, 'restore-removed-skill',
      { subject, restoreVersion: 2 }, 3)));
    assert.equal(restore.code, 'INVALID_ARGUMENT');
    assert.equal(restore.location, 'params.restoreVersion.skills');
    assert.equal(watermark(db), before);
    assert.deepEqual(revision(subject, 3).state.settings, { prompt: '当前设定' });
  });
});
