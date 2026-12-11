import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { operations as baseOperations, type CommandError, type Receipt, type TargetAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as validateBase } from '@rawdesk/contracts/base/validate';
import type { ApplyStep, OrganizationRelation, OrganizationSubject, RevisionSummary, WorkspaceRoots } from '@rawdesk/contracts/organization';
import { operations as organizationOperations } from '@rawdesk/contracts/organization/operations';
import { getValidator as validateOrganization } from '@rawdesk/contracts/organization/validate';
import type { InboxItem, SystemMessagePage } from '@rawdesk/contracts/owner';
import type { Assignment, Delivery, Worker } from '@rawdesk/contracts/work';
import { execute } from '@rawdesk/command-runtime/execute';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { organizationHandlers, organizationReadPort, organizationRevisionReaders } from '@rawdesk/command-runtime/organization-commands';
import type { AuthenticatedCaller, DomainChanges, RowRef } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, registerSessionToken, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { readAssignment } from '@rawdesk/assignments/work';
import { assignOccupant, type OccupantSettings } from '@rawdesk/occupancy/attempt';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { stableOrgEntityId, stableOrgObjectId } from '@rawdesk/organization/org';
import { organizationObject, roleRelations } from '@rawdesk/organization/relations';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { canAppointRole, hasRole, nodeWorkspace } from '@rawdesk/organization/workers';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions, startWorldWriter } from '@rawdesk/sqlite-store/writer';
import { readWorldView } from '../../src/runtime/world-views.js';
import { borrowMemoryWorldDb } from '../support/db-pool.js';

const instance = { deviceId: 'host', instanceId: 'proof' };
const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const workspace = { ownerDeviceId: instance.deviceId, rootId: 'work', relativePath: '.' };
const flatApplyRequestId = 'apply-flat-org';
const flatSteps: [ApplyStep, ...ApplyStep[]] = [
  { op: 'org', key: 'flat', displayName: '扁平测试组织' },
  { op: 'node', key: 'main', org: { key: 'flat' }, displayName: '默认节点', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'main' } },
  { op: 'role', key: 'editor', org: { key: 'flat' }, displayName: 'editor', executionScope: { key: 'main' }, responsibility: '执行编辑交付', prompt: '按需要工作。' },
  { op: 'role', key: 'reviewer', org: { key: 'flat' }, displayName: 'reviewer', executionScope: { key: 'main' }, responsibility: '执行复核交付', prompt: '按需要工作。' },
];
function makeRequest<M extends string, T extends TargetAddress, P extends object>(
  method: M, target: T, commandId: string, params: P, expectedVersion?: number,
) {
  return {
    protocolMajor: 1, method, target, commandId, params, ...(expectedVersion === undefined ? {} : { expectedVersion }),
  };
}
const roleSubject = (id: string) => ({ kind: 'role' as const, id });
const workerEntry = new URL('../../target/test/organization/organization-writer.js', import.meta.url);

type Mutation = keyof ReturnType<typeof organizationHandlers>;

function occupantSettings(worldId: string, scopeId: string): OccupantSettings {
  return { scope: 'node', worldId, scopeId, execution: instance, sessionId: 'proof-occupant', accountConfigVersion: '1', accountRef: 'account',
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

async function withFlatOrganization(
  use: (ctx: {
    world: ReturnType<typeof worldAddressFor>;
    orgId: string;
    businessId: string;
    roleIdFor: (key: string) => string;
    worldSubject: { kind: 'world'; id: string };
    worldScope: { scope: 'world'; worldId: string };
    businessScope: { scope: 'node'; worldId: string; scopeId: string };
    role: (id: string) => { deviceId: string; instanceId: string; worldId: string; roleId: string };
    dbOptions: { world: ReturnType<typeof worldAddressFor>; path: string; testSkipSync: true };
    db: ReturnType<typeof openWorldDatabase>;
    writer: ReturnType<typeof worldTransactions>;
    reader: {
      world: ReturnType<typeof worldAddressFor>;
      readonly commitSequence: number;
      findReceipt: () => undefined;
      readRow: (ref: RowRef) => { version: number; value: Record<string, unknown> } | undefined;
    };
    privateWrite: (changes: DomainChanges) => ReturnType<ReturnType<typeof worldTransactions>['commit']>;
    run: (request: WireCommandEnvelope & { method: Mutation }, caller?: AuthenticatedCaller) => Receipt;
    revisions: (subject: OrganizationSubject) => ReturnType<typeof organizationRevisionReaders['revisions.list']>;
    revision: (subject: OrganizationSubject, version: number) => ReturnType<typeof organizationRevisionReaders['revisions.read']>;
    read: (domain: string, id: string) => Record<string, unknown> | undefined;
    count: (domain: string) => unknown;
    lead: { deviceId: string; instanceId: string; worldId: string; roleId: string };
    leadCaller: ReturnType<typeof sessionCaller>;
    subject: { kind: 'role'; id: string };
  }) => Promise<void> | void,
) {
  const directory = mkdtempSync(join(tmpdir(), 'organization-proof-'));
  try {
    const create = makeRequest('organization.create', instance, 'world-flat', { workspace });
    const world = worldAddressFor(create, owner);
    const orgId = stableOrgEntityId(world.worldId, flatApplyRequestId, 'flat');
    const businessId = stableOrgObjectId(world.worldId, orgId, 'node', 'main');
    const roleIdFor = (key: string) => key === BUILTIN_RAW_ROLE_ID
      ? BUILTIN_RAW_ROLE_ID
      : stableOrgObjectId(world.worldId, orgId, 'role', key);
    const worldSubject = { kind: 'world' as const, id: world.worldId };
    const worldScope = { scope: 'world' as const, worldId: world.worldId };
    const businessScope = { scope: 'node' as const, worldId: world.worldId, scopeId: businessId };
    const role = (id: string) => ({ ...world, roleId: id });
    const dbOptions = { world, path: join(directory, 'flat.sqlite'), testSkipSync: true as const };
    const db = openWorldDatabase(dbOptions);
    try {
      const writer = worldTransactions(db, world, checkSessionWrite);
      const reader = { world, get commitSequence() { return watermark(db); }, findReceipt: () => undefined,
        readRow({ domain, id }: RowRef) {
          const result = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
          return result && { version: Number(result.version), value: JSON.parse(String(result.value_json)) as Record<string, unknown> };
        } };
      const privateWrite = (changes: DomainChanges) => writer.commit(makeRequest('proof.seed', world, 'seed', {}), owner, tx => {
        tx.apply(changes);
        return { status: 'applied', commandId: 'seed', commitSequence: tx.commitSequence, result: {} };
      });
      const handlers = organizationHandlers();
      const run = (request: WireCommandEnvelope & { method: Mutation }, caller = owner) => {
        const check = request.method === 'organization.create' ? validateBase() : validateOrganization();
        assert.ok(check(request), JSON.stringify(check.errors));
        return execute(writer, request, caller, handlers[request.method]);
      };
      const revisions = (subject: OrganizationSubject) => organizationRevisionReaders['revisions.list'](reader,
        makeRequest('revisions.list', world, 'list', { subject }), owner, watermark(db), 1);
      const revision = (subject: OrganizationSubject, version: number) => {
        const row = organizationRevisionReaders['revisions.read'](reader,
          makeRequest('revisions.read', world, 'revision', { subject, version }), owner);
        const check = validateOrganization(organizationOperations['revisions.read'].result);
        assert.ok(check(row), JSON.stringify(check.errors));
        return row;
      };
      const read = (domain: string, id: string) => reader.readRow({ domain, id })?.value;
      const count = (domain: string) => db.prepare('SELECT count(*) AS n FROM current_rows WHERE domain=?').get(domain)?.n;
      assert.ok(validateBase(baseOperations['organization.create'].result)(success(run(create))));
      const itemCount = count('owner-inbox.item');
      assert.equal(run(create).status, 'applied');
      assert.equal(count('owner-inbox.item'), itemCount);
      success(run(makeRequest('organization.apply', world, 'apply-flat', { requestId: flatApplyRequestId, steps: flatSteps })));
      assert.equal(revision(worldSubject, 1).state.values.relations!.length, 0);
      assert.equal(organizationReadPort.relations(reader, worldSubject)!.value.length, 0);
      assert.deepEqual(organizationReadPort.office(reader)!.value, workspace);

      const lead = role(roleIdFor('editor'));
      const session = { role: lead, execution: instance, ...businessScope, sessionId: 'chat',
        tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 }, occupancyGeneration: 1 };
      const tokenDigest = 'a'.repeat(64);
      const leadCaller = sessionCaller({ ...session, tokenDigest, revoked: false });
      privateWrite(registerSessionToken(session, tokenDigest));
      assert.equal(failure(run(create, leadCaller)).code, 'ACCESS_DENIED');
      const subject = roleSubject('assistant');
      await use({
        world, orgId, businessId, roleIdFor, worldSubject, worldScope, businessScope, role,
        dbOptions, db, writer, reader, privateWrite, run, revisions, revision, read, count,
        lead, leadCaller, subject,
      });
    } finally {
      db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it('creates roles and nodes safely, resolves update CAS conflicts, and records owner notices', () =>
  withFlatOrganization(async ({
    world, roleIdFor, businessScope, worldScope, dbOptions, reader, run, revision, read, count, lead, leadCaller, subject,
  }) => {
    const add = makeRequest('organization.create', world, 'add-role',
      { ...subject, displayName: '助手', executionScope: worldScope }, 0);
    const wrongWorld = { ...leadCaller, session: { ...leadCaller.session, role: { ...lead, worldId: 'foreign' } } };
    assert.equal(failure(run(add, wrongWorld)).code, 'ACCESS_DENIED');
    assert.equal(read('organization.role', subject.id), undefined);
    const project = { kind: 'node' as const, id: 'campaign' };
    const projectScope = { ...businessScope, scopeId: project.id };
    assert.equal(success(run(makeRequest('organization.create', world, 'add-node',
      { ...project, displayName: '项目', carriesBudget: true, carriesCredentials: true, executionScope: projectScope }, 0), leadCaller)).version, 1);
    assert.equal((revision(project, 1).state.values.executionScope as { scopeId?: string } | undefined)?.scopeId, project.id);
    assert.equal(success(run(add, leadCaller)).version, 1);
    assert.ok(read('organization.role', subject.id));
    assert.equal(read('organization.world', world.worldId)!.roleIds, undefined);

    const edges: OrganizationRelation[] = ['group-a', 'group-b'].map((relationId, index) => ({ relationId, kind: 'collaborates',
      from: roleSubject(roleIdFor(index === 0 ? 'editor' : 'reviewer')), to: subject, responsibility: index === 0 ? '写稿' : '验证' }));
    const update = makeRequest('organization.update', world, 'add-edges', { subject, changes: { relations: edges } }, 1);
    const conflict = makeRequest('organization.update', world, 'other-edit', { subject, changes: { displayName: '其他编辑' } }, 1);
    const thread = startWorldWriter({ ...dbOptions }, workerEntry);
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
    assert.equal(notice.body, 'editor更新了岗位「助手」的组织关系。');
    assert.equal(notice.status, 'resolved');
    assert.equal(notice.sourceRole.roleId, lead.roleId);
    assert.equal(notice.conversationId, 'owner/' + lead.roleId);
    assert.equal(revision(subject, 2).summary.previousVersion, 1);
  }));

it('revises and restores flat role settings and shape independently across revisions', () =>
  withFlatOrganization(({
    world, worldScope, role, roleIdFor, reader, privateWrite, run, revision, leadCaller, subject,
  }) => {
    success(run(makeRequest('organization.create', world, 'add-role',
      { ...subject, displayName: '助手', executionScope: worldScope }, 0), leadCaller));
    const edges: OrganizationRelation[] = ['group-a', 'group-b'].map((relationId, index) => ({ relationId, kind: 'collaborates',
      from: roleSubject(roleIdFor(index === 0 ? 'editor' : 'reviewer')), to: subject, responsibility: index === 0 ? '写稿' : '验证' }));
    success(run(makeRequest('organization.update', world, 'add-edges', { subject, changes: { relations: edges } }, 1), leadCaller));

    const skill = { packageId: 'review', version: '1' };
    const config = { name: '精审', roleDescription: '审稿' };
    const settings = { soul: '身份原文', prompt: '执行提示', configurations: [config], selectedConfiguration: config.name, skills: [skill] };
    const revise = makeRequest('organization.reviseSettings', world, 'settings', { subject, settings }, 2);
    assert.equal(failure(run(revise)).location, 'params.settings.skills');
    privateWrite({ rows: [{ ref: { domain: 'extensions.skillVersion', id: JSON.stringify([skill.packageId, skill.version]) },
      next: { version: 1, value: { ...skill, digest: 'f'.repeat(64), installedPath: 'skills/review/1',
        source: workspace, roleIds: [], name: '审稿', purpose: '人工校验' } } }] });
    assert.equal(success(run(revise)).version, 3);
    assert.deepEqual(organizationReadPort.settings(reader, role(subject.id), worldScope), { version: 3, value: settings });
    const settings2 = makeRequest('organization.reviseSettings', world, 'prompt-edit', { subject, settings: { prompt: '新提示' } }, 3);
    assert.equal(success(run(settings2)).version, 4);
    assert.deepEqual(revision(subject, 4).state.settings, { prompt: '新提示' });

    const restoreSettings = makeRequest('organization.reviseSettings', world, 'restore-settings', { subject, restoreVersion: 3 }, 4);
    assert.equal(success(run(restoreSettings)).restoredFrom, 3);
    assert.deepEqual(revision(subject, 5).state.settings, settings);
    const restoreShape = makeRequest('organization.update', world, 'restore-shape', { subject, restoreVersion: 1 }, 5);
    assert.equal(success(run(restoreShape)).version, 6);
    assert.equal(revision(subject, 6).state.settingsVersion, 5);
    assert.deepEqual(revision(subject, 2).state.values.relations, edges);
    assert.deepEqual(organizationReadPort.relations(reader, subject)!.value, []);
  }));

it('archives a settled role while preserving prior work and mail, then restores appointability', () =>
  withFlatOrganization(async ({
    world, worldScope, businessId, role, dbOptions, writer, reader, privateWrite, run, revisions, revision, read, lead, leadCaller, subject,
  }) => {
    success(run(makeRequest('organization.create', world, 'add-role',
      { ...subject, displayName: '助手', executionScope: worldScope }, 0), leadCaller));
    const ops = assignmentHandlers({ settingsFor() { throw Error('unexpected appointment'); }, sessions: { revoke: () => ({}) }, artifacts: { registered: () => undefined } });
    const dispatch = makeRequest('assignments.dispatch', lead, 'dispatch',
      { offeredTo: role(subject.id), workspace, messageId: 'offer', conversationId: 'proof-chat', body: '旧的派单' });
    const assigned = success(execute(writer, dispatch, owner, ops[dispatch.method])).assignment as Assignment;
    privateWrite(assignOccupant(reader, role(subject.id), occupantSettings(world.worldId, businessId), 0));
    const delivered = success(execute(writer, makeRequest('assignments.deliver', role(subject.id), 'deliver',
      { assignmentId: assigned.assignmentId, messageId: 'delivery', artifacts: [], body: '交货原文' }),
    owner, ops['assignments.deliver'])) as Delivery;
    const originalOffer = read('conversations.message', 'offer');
    const originalDelivery = read('assignments.delivery', delivered.deliveryId);
    const originalWork = readAssignment(reader, assigned.assignmentId);

    const archive = makeRequest('organization.archive', world, 'archive', { subject }, 1);
    assert.equal(success(run(archive)).version, 2);
    assert.equal(revision(subject, 2).state.archived, true);
    assert.ok(hasRole(reader, role(subject.id)));
    assert.equal(canAppointRole(reader, role(subject.id)), false);
    const newOffer = { ...dispatch, commandId: 'new-offer', params: { ...dispatch.params, messageId: 'new-offer' } };
    assert.equal(failure(execute(writer, newOffer, owner, ops['assignments.dispatch'])).code, 'INVALID_ARGUMENT');
    assert.equal(read('conversations.message', 'new-offer'), undefined);
    assert.deepEqual(read('conversations.message', 'offer'), originalOffer);
    assert.deepEqual(read('assignments.delivery', delivered.deliveryId), originalDelivery);
    assert.deepEqual(readAssignment(reader, assigned.assignmentId), originalWork);

    const oldReader = startWorldReader(dbOptions);
    const oldMailbox = await oldReader.request({ mailbox: { roleId: subject.id, conversationId: assigned.origin.conversationId } })
      .finally(() => oldReader.close());
    assert.ok(oldMailbox.conversationSnapshot?.entries.some(e => e.kind === 'message' && e.value.messageId === 'offer'));
    assert.equal(success(run(makeRequest('organization.update', world, 'restore-role', { subject, restoreVersion: 1 }, 2))).version, 3);
    assert.ok(canAppointRole(reader, role(subject.id)));
    assert.deepEqual(revisions(subject).revisions.map(({ version }) => version), [3, 2, 1]);
  }));

it('updates office and multi-root node configuration with revision restore preserving settingsVersion', () =>
  withFlatOrganization(({ world, businessId, businessScope, worldSubject, reader, run, revision }) => {
    const second = { ...workspace, rootId: 'second' };
    const third = { ...workspace, rootId: 'repo' };
    const node = { kind: 'node' as const, id: businessId };
    const roots: WorkspaceRoots = { preferredRoot: second, roots: [{ kind: 'folder', workspace }, { kind: 'folder', workspace: second },
      { kind: 'repository', workspace: third }] };
    const officeEdit = makeRequest('organization.update', world, 'office', { subject: worldSubject, changes: { office: third } }, 1);
    assert.equal(success(run(officeEdit)).version, 2);
    assert.deepEqual(revision(worldSubject, 1).state.values.office, workspace);
    assert.deepEqual(organizationReadPort.office(reader)!.value, third);
    const initRoots = { preferredRoot: workspace, roots: [{ kind: 'folder' as const, workspace }] };
    assert.equal(success(run(makeRequest('organization.update', world, 'init-root', { subject: node, changes: { roots: initRoots } }, 1))).version, 2);
    assert.deepEqual(organizationReadPort.roots(reader, businessScope)!.value.preferredRoot, workspace);
    assert.equal(success(run(makeRequest('organization.update', world, 'multi-root', { subject: node, changes: { roots } }, 2))).version, 3);
    assert.deepEqual(nodeWorkspace(reader, node.id), second);
    assert.deepEqual(organizationReadPort.roots(reader, businessScope)!.value, roots);
    assert.equal(success(run(makeRequest('organization.reviseSettings', world, 'rule', { subject: node, settings: { rules: '节点规则' } }, 3))).version, 4);
    assert.equal(revision(node, 4).state.settings!.rules, '节点规则');
    assert.equal(success(run(makeRequest('organization.update', world, 'old-root', { subject: node, restoreVersion: 2 }, 4))).version, 5);
    assert.deepEqual(nodeWorkspace(reader, node.id), workspace);
    assert.equal(organizationObject(reader, node)!.settingsVersion, 4);
  }));

function withDefaultWorld(use: (fixture: ReturnType<typeof organizationFixture>) => void, { inMemory = true } = {}) {
  const directory = inMemory ? undefined : mkdtempSync(join(tmpdir(), 'task-2-organization-'));
  try {
    const fixture = organizationFixture(directory ? join(directory, 'world.sqlite') : ':memory:');
    try {
      use(fixture);
    } finally {
      fixture.db.close();
    }
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}

const COMPANY_APPLY_ID = 'task-2-company-like';
const COMPANY_KEYS = { nodeDisplayName: '默认单元', includeRawLink: true };

function organizationFixture(path: string) {
  const start = makeRequest('organization.create', instance, 'create-default', { workspace });
  const world = worldAddressFor(start, owner);
  const ids = companyLikeIds(world.worldId, COMPANY_APPLY_ID, COMPANY_KEYS);
  const apply = makeRequest('organization.apply', world, 'apply-company', {
    requestId: COMPANY_APPLY_ID,
    steps: companyLikeApplySteps(COMPANY_KEYS),
  });
  const keyMap: Record<string, string> = {
    leader: ids.leadId,
    pm: ids.coordinatorId,
    worker: ids.executorId,
  };
  const roleId = (key: string) => key === BUILTIN_RAW_ROLE_ID ? BUILTIN_RAW_ROLE_ID : (keyMap[key] ?? key);
  const db = path === ':memory:'
    ? borrowMemoryWorldDb(world, false).db
    : openWorldDatabase({ world, path, testSkipSync: true });
  const tx = worldTransactions(db, world);
  const handlers = organizationHandlers();
  const readRow = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const reader = { world, readRow({ domain, id }: RowRef) {
    const row = readRow.get(domain, id);
    return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) as Record<string, unknown> };
  } };
  function run(request: WireCommandEnvelope & { method: Mutation }) {
    return execute(tx, request, owner, handlers[request.method]);
  }
  function seedWorldWithCompany() {
    const created = success(run(start));
    run(apply);
    return created;
  }
  function seed(changes: DomainChanges) {
    tx.commit(makeRequest('test.seed', world, 'seed', {}), owner, write => {
      write.apply(changes);
      return { commandId: 'seed', status: 'applied', result: {}, commitSequence: write.commitSequence };
    });
  }
  function revision(subject: OrganizationSubject, version: number) {
    return organizationRevisionReaders['revisions.read'](reader, makeRequest('revisions.read', world, 'read',
      { subject, version }), owner);
  }
  return { db, tx, run, seed, seedWorldWithCompany, revision, reader, start, apply, world,
    roleId,
    role: (key: string) => ({ ...world, roleId: roleId(key) }),
    worldSubject: { kind: 'world' as const, id: world.worldId },
    nodeSubject: { kind: 'node' as const, id: ids.nodeId },
    businessScope: { scope: 'node' as const, worldId: world.worldId, scopeId: ids.nodeId },
    notice(result: Record<string, unknown>) {
      return (reader.readRow({ domain: 'owner-inbox.item', id: String(result.itemId) })!.value as InboxItem).body;
    },
  };
}

it('1. creates the default world with initial revisions and preserves credential grants when tags change', () => {
  withDefaultWorld(({ db, run, seed, revision, start, apply, world, worldSubject, businessScope, reader, roleId }) => {
    const created = success(run(start));
    assert.ok(validateBase(baseOperations['organization.create'].result)(created));
    const worldRev = revision(worldSubject, 1);
    const initialItem = worldRev.summary.itemId;
    const rawState = revision(roleSubject(BUILTIN_RAW_ROLE_ID), 1);
    assert.equal(rawState.summary.itemId, initialItem);
    assert.match(rawState.state.settings!.prompt!, /子代理|贴身管家/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='owner-inbox.item'").get()?.n, 1);
    const notice = reader.readRow({ domain: 'owner-inbox.item', id: initialItem })?.value as InboxItem;
    assert.equal(notice?.body, '老板创建了世界，包含 0 个节点和 1 个岗位（RAW）。');
    assert.equal(notice.status, 'resolved');
    const sys = readWorldView(db, reader, { request: makeRequest('system.messages', world, 'sys-initial', {}),
      caller: owner, trustedOwner: true }) as SystemMessagePage;
    const noticeView = sys.messages.find(msg => msg.itemId === initialItem);
    const initialRevisions = (noticeView?.details as { revisions?: RevisionSummary[] } | undefined)?.revisions ?? [];
    assert.ok(initialRevisions.some(rev => JSON.stringify(rev) === JSON.stringify(worldRev.summary)));
    assert.equal(worldRev.summary.version, 1);
    assert.ok(worldRev.summary.changedFields.includes('relations'));
    assert.ok(!('previousVersion' in worldRev.summary));
    assert.deepEqual(worldRev.state.values.relations, []);

    success(run(apply));
    const relations = db.prepare('SELECT value_json FROM current_rows WHERE domain=?').all('organization.relation')
      .map(row => JSON.parse(String(row.value_json)) as OrganizationRelation);
    assert.deepEqual(
      relations.map(edge => [edge.from.id, edge.to.id]).sort(),
      [
        [roleId('raw'), roleId('leader')],
        [roleId('leader'), roleId('pm')],
        [roleId('pm'), roleId('worker')],
      ].sort(),
    );

    const ref = { domain: 'privacy.grant', id: 'existing-grant' };
    const grant = { scope: 'node' as const, worldId: world.worldId, scopeId: businessScope.scopeId, execution: instance, credentialRef: 'credential', granted: false };
    seed({ rows: [{ ref, expectedVersion: 0, next: { version: 1, value: grant } }] });
    const subject = roleSubject(roleId('pm'));
    const result = success(run(makeRequest('organization.update', world, 'tags', { subject,
      changes: { permissionTags: ['credential', 'release-notes'] } }, 1)));
    assert.deepEqual(result.changedFields, ['permissionTags']);
    assert.deepEqual(revision(subject, 2).state.values.permissionTags, ['credential', 'release-notes']);
    assert.deepEqual(reader.readRow(ref), { value: grant, version: 1 });
    assert.equal(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='privacy.grant'").get()?.n, 1);
  });
});

it('1. allows any authenticated role in the world to page and read revisions and rejects foreign roles', () => {
  withDefaultWorld(({ db, run, reader, seedWorldWithCompany, world, role, roleId, businessScope }) => {
    seedWorldWithCompany();
    const subject = roleSubject(roleId('worker'));
    for (let version = 1; version <= 21; version++) {
      success(run(makeRequest('organization.update', world, 'rename-' + version, { subject,
        changes: { displayName: 'Worker ' + version } }, version)));
    }
    const caller = sessionCaller({ role: role('raw'), execution: instance, scope: 'node', worldId: world.worldId, scopeId: businessScope.scopeId,
      sessionId: 'raw-chat', tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 },
      occupancyGeneration: 1, tokenDigest: 'a'.repeat(64), revoked: false });
    const foreign = sessionCaller({ ...caller.session, role: { ...caller.session.role, worldId: 'foreign' } });
    const list = makeRequest('revisions.list', world, 'list', { subject });
    const first = organizationRevisionReaders['revisions.list'](reader, list, caller, watermark(db), 1);
    assert.deepEqual(first.revisions.map(row => row.version), Array.from({ length: 20 }, (_, index) => 22 - index));
    assert.equal(first.position.complete, false);
    assert.ok(first.position.nextCursor);
    success(run(makeRequest('organization.update', world, 'rename-later', { subject,
      changes: { displayName: 'Worker later' } }, 22)));
    const second = organizationRevisionReaders['revisions.list'](reader,
      { ...list, params: { subject, cursor: first.position.nextCursor } }, caller, watermark(db), 1);
    assert.deepEqual(second.revisions.map(row => row.version), [2, 1]);
    assert.equal(second.position.complete, true);
    assert.equal(second.position.nextCursor, undefined);
    const read = makeRequest('revisions.read', world, 'read', { subject, version: 1 });
    assert.equal(organizationRevisionReaders['revisions.read'](reader, read, caller).state.values.displayName, '执行专员');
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
  settingsFor: (_tx, worker) => occupantSettings(worker.worldId, worker.scope === 'node' ? worker.scopeId! : worker.worldId),
  sessions: { revoke: () => ({}) },
  artifacts: { registered: () => undefined },
});

function spawn(fixture: ReturnType<typeof organizationFixture>, parentKey: string, baseRoleKey: string, commandId: string) {
  return execute(fixture.tx, makeRequest('organization.spawnWorker', fixture.role(parentKey), commandId,
    { baseRoleId: fixture.roleId(baseRoleKey), displayName: '临时执行岗' }), owner, workerCommands['organization.spawnWorker']);
}

it('2. projects closed Workers as archived and keeps their historical revisions intact without parent-synthesized relations', () => {
  withDefaultWorld(fixture => {
    const { db, tx, run, revision, seedWorldWithCompany, world, reader } = fixture;
    seedWorldWithCompany();
    const worker = success(spawn(fixture, 'pm', 'worker', 'spawn-active')) as Worker;
    const subject = roleSubject(worker.role.roleId);
    // This edit captures a persisted active revision before the runtime closes the Worker.
    success(run(makeRequest('organization.update', world, 'rename-active', { subject, changes: { displayName: '活跃执行岗' } }, 1)));
    assert.equal(organizationObject(reader, subject)!.values.relations, undefined);
    assert.equal(organizationObject(reader, subject)!.archived, false);
    assert.ok(canAppointRole(reader, worker.role));
    const closed = execute(tx, makeRequest('occupancy.close', worker.role, 'close-active',
      { occupancyGeneration: 1 }, 1), owner, workerCommands['occupancy.close']);
    assert.equal(success(closed).archived, true);
    assert.equal(organizationObject(reader, subject)!.archived, true);
    assert.equal(organizationObject(reader, subject)!.values.relations, undefined);
    assert.equal(canAppointRole(reader, worker.role), false);
    assert.equal(hasRole(reader, worker.role), true);
    assert.equal(revision(subject, 2).state.archived, false);
    const restore = makeRequest('organization.update', world, 'restore-closed', { subject, restoreVersion: 1 }, 2);
    const before = watermark(db);
    const error = failure(run(restore));
    assert.equal(error.code, 'INVALID_ARGUMENT');
    assert.equal(error.location, 'params.restoreVersion.archived');
    assert.equal(watermark(db), before);
    assert.equal(organizationObject(reader, subject)!.version, 2);
    assert.equal(organizationObject(reader, subject)!.archived, true);
    assert.equal(canAppointRole(reader, worker.role), false);
  });
});

it('3. spawns Workers with a consistent scope and rejects retired/RAW templates and archived parents', () => {
  withDefaultWorld(fixture => {
    const { db, run, seedWorldWithCompany, reader, world, businessScope, roleId } = fixture;
    seedWorldWithCompany();
    success(run(makeRequest('organization.create', world, 'new-world-role', { ...roleSubject('assistant'),
      displayName: '助手', executionScope: { scope: 'world', worldId: world.worldId } }, 0)));
    for (const template of ['worker', 'assistant'] as const) {
      const worker = success(spawn(fixture, 'pm', template, 'spawn-' + template)) as Worker;
      const seat = reader.readRow({ domain: 'organization.role', id: worker.role.roleId })!.value;
      assert.equal(seat.scope, 'node');
      assert.equal(seat.worldId, world.worldId);
      assert.equal(seat.scopeId, businessScope.scopeId);
      assert.deepEqual(organizationObject(reader, roleSubject(worker.role.roleId))!.values.executionScope, businessScope);
    }
    assert.equal(failure(spawn(fixture, 'pm', BUILTIN_RAW_ROLE_ID, 'blocked-raw')).location, 'params.baseRoleId');
    success(run(makeRequest('organization.archive', world, 'archive-template', { subject: roleSubject(roleId('worker')) }, 1)));
    const before = db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='organization.worker'").get()?.n;
    assert.equal(failure(spawn(fixture, 'pm', 'worker', 'blocked-template')).location, 'params.baseRoleId');
    success(run(makeRequest('organization.archive', world, 'archive-parent', { subject: roleSubject(roleId('pm')) }, 1)));
    assert.equal(failure(spawn(fixture, 'pm', 'assistant', 'blocked-parent')).location, 'target.roleId');
    assert.equal(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='organization.worker'").get()?.n, before);
  });
});

it('4. summarizes owner changes in a resolved item and links to the complete revisions', () => {
  withDefaultWorld(({ db, run, notice, seedWorldWithCompany, world, worldSubject, nodeSubject, revision, reader, roleId }) => {
    seedWorldWithCompany();
    const subject = roleSubject(roleId('worker'));
    const retained: OrganizationRelation = { relationId: 'editing', kind: 'collaborates',
      from: roleSubject(roleId('pm')), to: subject, responsibility: '旧职责' };
    const removed = { ...retained, relationId: 'removed' };
    const added = { ...retained, relationId: 'added', responsibility: '新关系' };
    const relations = { subject, changes: { relations: [retained, removed] } };
    success(run(makeRequest('organization.update', world, 'relations-start', relations, 1)));
    const updated = [{ ...retained, responsibility: '新职责' }, added];
    const edit = success(run(makeRequest('organization.update', world, 'relations-edit', { subject,
      changes: { relations: updated, displayName: '审稿员' } }, 2)));
    assert.equal(notice(edit), '老板将岗位「执行专员」改名为「审稿员」，并更新了组织关系。');
    const item = reader.readRow({ domain: 'owner-inbox.item', id: String(edit.itemId) })?.value;
    assert.equal(item?.status, 'resolved');
    const sys = readWorldView(db, reader, { request: makeRequest('system.messages', world, 'sys-edit', {}),
      caller: owner, trustedOwner: true }) as SystemMessagePage;
    const editView = sys.messages.find(msg => msg.itemId === String(edit.itemId));
    assert.deepEqual((editView?.details as { revisions?: RevisionSummary[] } | undefined)?.revisions, [edit]);
    assert.equal(revision(subject, 3).summary.author.kind, 'owner');
    assert.deepEqual(revision(subject, 2).state.values.relations, [retained, removed]);
    assert.deepEqual(revision(subject, 3).state.values.relations, updated);
    const second = { ...workspace, rootId: 'second', relativePath: 'drafts' };
    const office = notice(success(run(makeRequest('organization.update', world, 'office', { subject: worldSubject,
      changes: { office: second } }, 1))));
    assert.equal(office, '老板更新了世界的办公室。');
    assert.deepEqual(revision(worldSubject, 2).state.values.office, second);
    const roots = { preferredRoot: second, roots: [{ kind: 'folder', workspace: second }] };
    const rootChange = notice(success(run(makeRequest('organization.update', world, 'roots', { subject: nodeSubject,
      changes: { roots } }, 1))));
    assert.equal(rootChange, '老板更新了节点「默认单元」的工作目录。');
    assert.deepEqual(revision(nodeSubject, 2).state.values.roots, roots);
    const archived = notice(success(run(makeRequest('organization.archive', world, 'archive', { subject }, 3))));
    assert.equal(archived, '老板撤回了岗位「审稿员」。');
    assert.equal(revision(subject, 4).state.archived, true);
    const restored = notice(success(run(makeRequest('organization.update', world, 'restore', { subject, restoreVersion: 3 }, 4))));
    assert.equal(restored, '老板恢复了岗位「审稿员」。');
    assert.equal(revision(subject, 5).state.archived, false);
  });
});

it('5. accepts defaultRoot only on roles and retains it as a role revision', () => {
  withDefaultWorld(({ db, run, revision, seedWorldWithCompany, world, worldSubject, nodeSubject, roleId }) => {
    seedWorldWithCompany();
    const changes = { defaultRoot: { ...workspace, rootId: 'role-default' } };
    const before = watermark(db);
    for (const subject of [worldSubject, nodeSubject]) {
      const error = failure(run(makeRequest('organization.update', world, 'invalid-root-' + subject.kind, { subject, changes }, 1)));
      assert.equal(error.code, 'INVALID_ARGUMENT');
      assert.equal(error.location, 'params.changes.defaultRoot');
    }
    assert.equal(watermark(db), before);
    const subject = roleSubject(roleId('pm'));
    assert.equal(success(run(makeRequest('organization.update', world, 'role-root', { subject, changes }, 1))).version, 2);
    assert.deepEqual(revision(subject, 2).state.values.defaultRoot, changes.defaultRoot);
  });
});

it('6. rejects presetId on world creation before committing any world rows, revisions or inbox items', () => {
  withDefaultWorld(({ db, tx, start }) => {
    const handler = organizationHandlers()['organization.create'];
    const withPreset = { ...start, params: { ...start.params, presetId: 'default' } } as unknown as typeof start;
    const error = failure(execute(tx, withPreset, owner, handler));
    assert.equal(error.code, 'INVALID_ARGUMENT');
    assert.equal(error.location, 'params.presetId');
    assert.equal(watermark(db), 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM current_rows').get()?.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM command_receipts').get()?.n, 0);
  });
});

it('7. points restore failures at the historical revision field and leaves the current version in place', () => {
  withDefaultWorld(({ db, run, seed, revision, seedWorldWithCompany, world, worldSubject, roleId }) => {
    seedWorldWithCompany();
    const current = revision(worldSubject, 1);
    const old = { ...current, state: { ...current.state, values: { ...current.state.values, defaultRoot: workspace } } };
    seed({ rows: [{ ref: { domain: 'organization.revision', id: JSON.stringify(['world', world.worldId, 1]) },
      next: { version: 1, value: old } }] });
    const error = failure(run(makeRequest('organization.update', world, 'restore-old-root',
      { subject: worldSubject, restoreVersion: 1 }, 1)));
    assert.equal(error.code, 'INVALID_ARGUMENT');
    assert.equal(error.location, 'params.restoreVersion.defaultRoot');

    const subject = roleSubject(roleId('pm'));
    const skill = { packageId: 'removed', version: '1' };
    const skillId = JSON.stringify([skill.packageId, skill.version]);
    seed({ rows: [{ ref: { domain: 'extensions.skillVersion', id: skillId }, next: { version: 1, value: skill } }] });
    success(run(makeRequest('organization.reviseSettings', world, 'save-skill', { subject, settings: { skills: [skill] } }, 1)));
    success(run(makeRequest('organization.reviseSettings', world, 'remove-skill', { subject, settings: { prompt: '当前设定' } }, 2)));
    db.prepare("DELETE FROM current_rows WHERE domain='extensions.skillVersion' AND id=?").run(skillId);
    const before = watermark(db);
    const restore = failure(run(makeRequest('organization.reviseSettings', world, 'restore-removed-skill',
      { subject, restoreVersion: 2 }, 3)));
    assert.equal(restore.code, 'INVALID_ARGUMENT');
    assert.equal(restore.location, 'params.restoreVersion.skills');
    assert.equal(watermark(db), before);
    assert.deepEqual(revision(subject, 3).state.settings, { prompt: '当前设定' });
  });
});
