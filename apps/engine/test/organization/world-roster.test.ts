import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { organizationHandlers, organizationRevisionReaders } from '@rawdesk/command-runtime/organization-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type {
  CreateWorldRequest,
  CreatedOrganization,
  WireCommandEnvelope,
} from '@rawdesk/contracts/base';
import type { OrganizationApplyResult, RevisionSummary } from '@rawdesk/contracts/organization';
import { getValidator } from '@rawdesk/contracts/organization/validate';
import type { SystemMessagePage } from '@rawdesk/contracts/owner';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import {
  BUILTIN_RAW_DEFAULT_PROMPT,
  BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
  BUILTIN_RAW_DISPLAY_NAME,
  BUILTIN_RAW_OWNER_CONVERSATION_ID,
  BUILTIN_RAW_ROLE_ID,
  stampCreatedMember,
  worldAddressFor,
} from '@rawdesk/organization/world';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { repairArchivedOrganizations } from '../../src/execution/archive-worker.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { mailHandlers } from '../../src/runtime/mail-routes.js';
import { readRoster } from '../../src/runtime/world-runtime.js';
import { readWorldActivity, readWorldView } from '../../src/runtime/world-views.js';

const instance = { deviceId: 'dev-3g04', instanceId: 'inst-3g04' };
const owner: AuthenticatedCaller = {
  source: instance,
  principal: 'owner',
  subjectId: 'owner',
  sourceGeneration: 1,
};

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) {
    try {
      cleanup.pop()!();
    } catch {
      // Best-effort cleanup of temp workspaces and closed SQLite handles.
    }
  }
});

function createWorldHarness(commandId = 'create-world') {
  const dir = mkdtempSync(join(tmpdir(), 'rd-3g04-unit-'));
  const officeRoot = join(dir, 'office');
  mkdirSync(officeRoot, { recursive: true });
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const createRequest: CreateWorldRequest = {
    protocolMajor: 1,
    commandId,
    method: 'organization.create',
    target: instance,
    params: { workspace },
  };
  const world = worldAddressFor(createRequest, owner);
  const dbPath = join(dir, 'world.sqlite');
  let db = openWorldDatabase({ path: dbPath, world, testSkipSync: true });
  cleanup.push(() => {
    try {
      db.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });

  const build = { buildId: '3g04-test', artifactDigest: '1'.repeat(64) };
  const startOptions = {
    instance,
    endpoint: { instanceId: instance.instanceId, instanceRoot: dir },
    launch: 'launch-3g04',
    previous: [],
    buildId: build.buildId,
    build,
  };
  const mail = mailHandlers(world, officeRoot);
  const org = organizationHandlers();
  let writer = worldTransactions(db, world);

  const handlerFor = (method: string) =>
    (org as Record<string, ReturnType<typeof organizationHandlers>[keyof ReturnType<typeof organizationHandlers>] | undefined>)[method] ??
    mail(method as Parameters<typeof mail>[0]);

  const run = (
    cmdId: string,
    method: string,
    target: WireCommandEnvelope['target'],
    params: Record<string, unknown>,
    expectedVersion?: number,
    caller: AuthenticatedCaller = owner,
  ) => {
    const wire = {
      protocolMajor: 1 as const,
      commandId: cmdId,
      method,
      target,
      params,
      ...(expectedVersion !== undefined && { expectedVersion }),
    } as WireCommandEnvelope;
    return execute(writer, wire, caller, handlerFor(method) as never);
  };

  const reopen = () => {
    db.close();
    db = openWorldDatabase({ path: dbPath, world, testSkipSync: true });
    writer = worldTransactions(db, world);
  };

  const readCurrentRoster = async (): Promise<CreatedOrganization> => {
    const read = snapshotReader(db);
    const result = await readRoster(world, {
      async read(query = {}) {
        return read(query);
      },
    });
    if (!result) throw new Error('Expected world roster');
    return result;
  };

  const txReader = () => ({
    world,
    readRow: (ref: { domain: string; id: string }) => {
      const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) as Record<string, unknown> };
    },
  });

  const readView = (method: string, params: Record<string, unknown> = {}, target: WireCommandEnvelope['target'] = world) =>
    readWorldView(db, txReader(), {
      caller: owner,
      trustedOwner: true,
      request: { protocolMajor: 1, commandId: 'q-' + method, method, target, params } as never,
    });

  const readActivity = (params: Record<string, unknown> = {}) =>
    readWorldActivity(db, world, {
      caller: owner,
      trustedOwner: true,
      request: { protocolMajor: 1, commandId: 'q-act', method: 'activity.query', target: world, params } as never,
    }, { connectionGeneration: 1 });

  const readRevision = (subject: { kind: 'world' | 'org' | 'node' | 'role'; id: string }, version: number) =>
    organizationRevisionReaders['revisions.read'](txReader(), {
      protocolMajor: 1, commandId: 'rev', method: 'revisions.read', target: world, params: { subject, version },
    }, owner);

  return {
    dir,
    officeRoot,
    workspace,
    world,
    createRequest,
    get db() {
      return db;
    },
    get writer() {
      return writer;
    },
    startOptions,
    run,
    reopen,
    read: txReader,
    readCurrentRoster,
    readView,
    readActivity,
    readRevision,
  };
}

function organizationTree() {
  const harness = createWorldHarness();
  expect(harness.run('create-world', 'organization.create', instance, harness.createRequest.params).status).toBe('applied');
  const org = { key: 'company' };
  const department = { op: 'node', org, kind: 'department', carriesBudget: false, carriesCredentials: false, executionScope: 'world' };
  const applied = harness.run('tree', 'organization.apply', harness.world, { requestId: 'tree', steps: [
    ...companyLikeApplySteps({ includeRawLink: true }),
    { ...department, key: 'dept', displayName: '部门', parent: { key: 'main' } },
    { ...department, key: 'team', displayName: '小组', parent: { key: 'dept' } },
    { op: 'role', org, key: 'staff', displayName: '组员', node: { key: 'team' }, executionScope: 'world',
      responsibility: '组内工作', prompt: '处理任务' },
  ] });
  if ('error' in applied) throw Error(JSON.stringify(applied.error));
  return { harness, keys: (applied.result as OrganizationApplyResult).keys };
}

describe('world creation to live roster', () => {
  it('archives a node subtree by membership, then the whole org including direct roles, without revising archived children twice', async () => {
    const { harness, keys } = organizationTree();
    const archive = (kind: string, id: string) => harness.run('archive-' + kind, 'organization.archive', harness.world,
      { subject: { kind, id } }, 1);
    const nodeReceipt = archive('node', keys.main!);
    if ('error' in nodeReceipt) throw Error(JSON.stringify(nodeReceipt.error));
    const changes = snapshotReader(harness.db)({ eventsAfter: 0 }).events.filter(event =>
      event.kind === 'organization.changed' && event.commandId === nodeReceipt.commandId);
    expect(changes.map(event => event.commitSequence)).toEqual(Array(4).fill(nodeReceipt.commitSequence));
    expect(changes.map(event => (event.data.revisions as RevisionSummary[])[0]!.subject.id).sort())
      .toEqual([keys.main, keys.dept, keys.team, keys.staff].sort());
    const partial = await harness.readCurrentRoster();
    expect(partial.structure!.objects.filter(obj => obj.archived).map(obj => obj.subject.id).sort())
      .toEqual([keys.main, keys.dept, keys.team, keys.staff].sort());
    expect(partial.roles.map(role => role.address.roleId).sort()).toEqual(['raw', keys.lead, keys.executor, keys.coordinator].sort());
    expect(harness.run('restore-staff', 'organization.update', harness.world,
      { subject: { kind: 'role', id: keys.staff }, restoreVersion: 1 }, 2)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    const receipt = archive('org', keys.company!);
    expect(receipt.status).toBe('applied');
    expect(archive('org', keys.company!)).toEqual(receipt);
    harness.reopen();
    const roster = await harness.readCurrentRoster();
    expect(roster.roles.map(role => role.address.roleId)).toEqual(['raw']);
    expect(roster.structure!.orgs).toMatchObject([{ archived: true, revision: 2 }]);
    for (const object of roster.structure!.objects.filter(obj => obj.orgId === keys.company)) {
      expect(object).toMatchObject({ archived: true, version: 2 });
      expect(harness.readRevision(object.subject, 2).summary).toMatchObject({ previousVersion: 1, changedFields: ['archived'] });
    }
    const restore = (kind: string, id: string, version: number, restoreVersion: number) => {
      const restored = harness.run('restore-' + id + version, 'organization.update', harness.world,
        { subject: { kind, id }, restoreVersion }, version);
      if ('error' in restored) throw Error(JSON.stringify(restored.error));
      expect(restored.status).toBe('applied');
    };
    restore('org', keys.company!, 2, 1);
    restore('node', keys.main!, 2, 1);
    restore('org', keys.company!, 3, 2);
    expect(harness.readRevision({ kind: 'node', id: keys.main! }, 4).state.archived).toBe(true);
  });

  it('repairs live members below archived organizations and nodes once on writer recovery', async () => {
    const { harness, keys } = organizationTree();
    const other = harness.run('other', 'organization.apply', harness.world, { requestId: 'other', steps: companyLikeApplySteps() });
    expect(other.status).toBe('applied');
    const { orgId } = companyLikeIds(harness.world.worldId, 'other');
    harness.db.prepare(`UPDATE current_rows SET value_json=json_set(value_json, '$.organization.archived', json('true'))
      WHERE (domain='organization.org' AND id=?) OR (domain='organization.node' AND id=?)`).run(orgId, keys.main!);
    harness.reopen();
    const commit = worldCommit(harness.writer, harness.world, owner);
    const placement = placementExecution(harness.db, harness.writer, commit, {
      closeWorker: { decide() { throw Error('Unexpected Worker'); } }, resolveTarget: () => undefined, canReadArtifact: () => false,
    }, async () => {});
    const repair = () => repairArchivedOrganizations(commit, owner, placement.handlers);
    expect(repair()).toBeUndefined();
    const fixed = await harness.readCurrentRoster();
    expect(fixed.roles.map(role => role.address.roleId).sort()).toEqual(['raw', keys.lead, keys.executor, keys.coordinator].sort());
    expect(fixed.structure!.objects.filter(obj => obj.orgId === orgId && obj.archived)).toHaveLength(4);
    expect(harness.readRevision({ kind: 'role', id: keys.staff! }, 2).state.archived).toBe(true);
    const read = snapshotReader(harness.db);
    const before = read({ eventsAfter: 0 });
    expect(repair()).toBeUndefined();
    expect(read({ eventsAfter: 0 })).toEqual(before);
  });

  it('creates empty world with RAW only, applies orgs atomically, preserves structure across reopen, and replays world creation identically', async () => {
    const worldHarness = createWorldHarness('create-default');
    const createdEmpty = worldHarness.run('create-default', 'organization.create', instance, worldHarness.createRequest.params);
    expect(createdEmpty).toMatchObject({
      status: 'applied',
      result: {
        world: worldHarness.world,
        version: 1,
        roles: [{ address: { ...worldHarness.world, roleId: BUILTIN_RAW_ROLE_ID }, displayName: BUILTIN_RAW_DISPLAY_NAME }],
      },
    });
    const createdOrg = (createdEmpty as unknown as { result: CreatedOrganization }).result;
    expect(createdOrg.structure?.orgs).toEqual([]);

    // Exact command replay yields identical CreatedOrganization receipt and never writes a second world.
    const replayEmpty = execute(
      worldHarness.writer,
      worldHarness.createRequest,
      owner,
      organizationHandlers()['organization.create'],
    );
    expect(replayEmpty).toEqual(createdEmpty);
    expect(worldHarness.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='organization.world'").get()).toEqual({ n: 1 });
    expect(worldHarness.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='privacy.grant'").get()).toEqual({ n: 0 });

    const worldRow = JSON.parse(
      String(worldHarness.db.prepare("SELECT value_json FROM current_rows WHERE domain='organization.world' AND id=?").get(worldHarness.world.worldId)!.value_json),
    );
    expect(worldRow).not.toHaveProperty('roleIds');
    expect(worldRow).not.toHaveProperty('businessId');
    expect(worldRow).not.toHaveProperty('installedPresets');

    // Apply company-like organization and reopen DB to verify persistence.
    const applyRequestId = 'apply-3g04';
    const applyReceipt = worldHarness.run('apply-org', 'organization.apply', worldHarness.world, {
      requestId: applyRequestId,
      steps: companyLikeApplySteps({ includeRawLink: true }),
    });
    expect(applyReceipt).toMatchObject({ status: 'applied' });
    const ids = companyLikeIds(worldHarness.world.worldId, applyRequestId);
    expect((applyReceipt as unknown as { result: OrganizationApplyResult }).result.keys).toMatchObject({
      company: ids.orgId,
      main: ids.nodeId,
      lead: ids.leadId,
      coordinator: ids.coordinatorId,
      executor: ids.executorId,
    });

    worldHarness.reopen();
    const companyRoster = await worldHarness.readCurrentRoster();
    expect(companyRoster.structure?.orgs).toEqual([
      { id: ids.orgId, displayName: '测试组织', revision: 1, archived: false },
    ]);

    const rawObj = companyRoster.structure!.objects.find(obj => obj.subject.kind === 'role' && obj.subject.id === BUILTIN_RAW_ROLE_ID)!;
    expect(rawObj.values).toMatchObject({
      displayName: BUILTIN_RAW_DISPLAY_NAME,
      executionScope: { scope: 'world', worldId: worldHarness.world.worldId },
      responsibility: BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
    });
    expect(rawObj.values.permissionTags).toBeUndefined();
    expect(rawObj.settings?.prompt).toBe(BUILTIN_RAW_DEFAULT_PROMPT);
    expect(rawObj.settings?.soul).toBeUndefined();

    const nodeObj = companyRoster.structure!.objects.find(obj => obj.subject.kind === 'node' && obj.subject.id === ids.nodeId)!;
    expect(nodeObj).toMatchObject({
      orgId: ids.orgId,
      kind: 'unit',
      carriesBudget: true,
      carriesCredentials: true,
    });
    for (const roleId of [ids.leadId, ids.coordinatorId, ids.executorId]) {
      const roleObj = companyRoster.structure!.objects.find(obj => obj.subject.kind === 'role' && obj.subject.id === roleId)!;
      expect(roleObj.orgId).toBe(ids.orgId);
      expect(roleObj.values.permissionTags).toBeUndefined();
      expect(roleObj.settings?.prompt).toBeTruthy();
    }
    expect(companyRoster.roles.map(r => r.address.roleId)).toEqual(
      expect.arrayContaining([BUILTIN_RAW_ROLE_ID, ids.leadId, ids.coordinatorId, ids.executorId]),
    );
  });

  it('persists editable RAW default text across reopen while rejecting RAW archive/mutation', async () => {
    const h = createWorldHarness('create-raw-edit');
    expect(h.run('create-raw-edit', 'organization.create', instance, h.createRequest.params).status).toBe('applied');
    const applyRes = h.run('apply-raw-test', 'organization.apply', h.world, {
      requestId: 'apply-raw-test',
      steps: companyLikeApplySteps(),
    });
    expect(applyRes.status).toBe('applied');
    const nodeId = companyLikeIds(h.world.worldId, 'apply-raw-test').nodeId;

    const rawSubject = { kind: 'role' as const, id: BUILTIN_RAW_ROLE_ID };
    const updatedResp = h.run(
      'edit-raw-resp',
      'organization.update',
      h.world,
      { subject: rawSubject, changes: { responsibility: '由老板直接定义的总控职责。' } },
      1,
    );
    expect(updatedResp).toMatchObject({ status: 'applied', result: { subject: rawSubject, version: 2 } });

    const revisedPrompt = h.run(
      'edit-raw-prompt',
      'organization.reviseSettings',
      h.world,
      { subject: rawSubject, settings: { prompt: '新版 RAW 默认执行提示', soul: '贴身助手补充人设' } },
      2,
    );
    expect(revisedPrompt).toMatchObject({ status: 'applied', result: { subject: rawSubject, version: 3 } });

    // Archive RAW, rename RAW, or widen RAW permissions/scope must fail.
    expect(h.run('arch-raw', 'organization.archive', h.world, { subject: rawSubject }, 3)).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.subject' },
    });
    expect(h.run('rename-raw', 'organization.update', h.world, {
      subject: rawSubject,
      changes: { displayName: 'NotRAW' },
    }, 3)).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.changes.displayName' },
    });
    expect(h.run('scope-raw', 'organization.update', h.world, {
      subject: rawSubject,
      changes: { executionScope: { scope: 'node', worldId: h.world.worldId, scopeId: nodeId } },
    }, 3)).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.changes.executionScope' },
    });
    expect(h.run('priv-raw', 'organization.update', h.world, {
      subject: rawSubject,
      changes: { permissionTags: ['privateData'] },
    }, 3)).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.changes.permissionTags' },
    });

    expect(existsSync(join(h.dir, 'world.sqlite'))).toBe(true);

    h.reopen();
    const reopenedRoster = await h.readCurrentRoster();
    const rawAfter = reopenedRoster.structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === BUILTIN_RAW_ROLE_ID)!;
    expect(rawAfter.version).toBe(3);
    expect(rawAfter.values.responsibility).toBe('由老板直接定义的总控职责。');
    expect(rawAfter.settings?.prompt).toBe('新版 RAW 默认执行提示');
  });

  it('creates and archives a world-root role on an empty world, commits notices atomically, and keeps roster & system notices aligned after mail envelope deletion', async () => {
    const h = createWorldHarness('create-empty');
    expect(h.run('create-empty', 'organization.create', instance, h.createRequest.params).status).toBe('applied');

    const worldScope = { scope: 'world' as const, worldId: h.world.worldId };
    const validateMemberParams = getValidator('#/definitions/CreateMemberParams');
    expect(validateMemberParams({ kind: 'node', id: 'bad-node-1', displayName: 'Bad1', executionScope: worldScope })).toBe(false);
    expect(validateMemberParams({ kind: 'node', id: 'bad-node-1b', displayName: 'Bad1b', carriesBudget: true, executionScope: worldScope })).toBe(false);
    for (const [badInput, expectedLoc] of [
      [{ kind: 'node' as const, id: 'bad-node-2', displayName: 'Bad2', carriesBudget: true, carriesCredentials: true, executionScope: worldScope, permissionTags: ['read'] }, 'params.permissionTags'],
      [{ kind: 'node' as const, id: 'bad-node-3', displayName: 'Bad3', carriesBudget: true, carriesCredentials: true, executionScope: worldScope, defaultRoot: h.workspace }, 'params.defaultRoot'],
      [{ kind: 'node' as const, id: 'bad-node-4', displayName: 'Bad4', carriesBudget: true, carriesCredentials: true, executionScope: worldScope, selection: { accountRef: 'acc', driverId: 'codex', model: 'm' } }, 'params.selection'],
      [{ kind: 'role' as const, id: 'bad-role-2', displayName: 'BadR2', executionScope: worldScope, roots: { preferredRoot: h.workspace, roots: [{ kind: 'folder' as const, workspace: h.workspace }] } }, 'params.roots'],
    ] as const) {
      expect(validateMemberParams(badInput)).toBe(false);
      expect(() => stampCreatedMember(h.read(), badInput as never)).toThrow(
        expect.objectContaining({ code: 'INVALID_ARGUMENT', location: expectedLoc }),
      );
      expect(h.run('reject-' + badInput.id, 'organization.create', h.world, badInput as never, 0)).toMatchObject({
        status: 'failed',
        error: { code: 'INVALID_ARGUMENT', location: expectedLoc },
      });
    }

    const createCustom = h.run('create-custom', 'organization.create', h.world, {
      kind: 'role',
      id: 'scout',
      displayName: '侦察岗',
      executionScope: worldScope,
      responsibility: '汇总世界公开材料。',
    }, 0);
    expect(createCustom).toMatchObject({ status: 'applied', result: { kind: 'role', id: 'scout', version: 1 } });
    const createNoticeCommit = (createCustom as { commitSequence: number }).commitSequence;

    const customObj = (await h.readCurrentRoster()).structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === 'scout')!;
    expect(customObj.archived).toBe(false);

    const archiveCustom = h.run('archive-custom', 'organization.archive', h.world, {
      subject: { kind: 'role', id: 'scout' },
    }, 1);
    expect(archiveCustom).toMatchObject({ status: 'applied', result: { subject: { kind: 'role', id: 'scout' }, version: 2 } });

    h.run('seed-mail', 'conversation.send', h.world, {
      messageId: 'org-notice-mail',
      conversationId: BUILTIN_RAW_OWNER_CONVERSATION_ID,
      workspace: h.workspace,
      recipients: [{ ...h.world, roleId: BUILTIN_RAW_ROLE_ID }],
      body: '已读组织变动通知',
    });
    expect(h.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='conversations.message'").get()).toEqual({ n: 1 });

    h.db.exec("DELETE FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery', 'conversations.roundDelivery')");
    h.reopen();

    const postDeleteRoster = await h.readCurrentRoster();
    expect(postDeleteRoster.roles.map(r => r.address.roleId)).toEqual([BUILTIN_RAW_ROLE_ID]);
    const archivedScout = postDeleteRoster.structure!.objects.find(o => o.subject.id === 'scout')!;
    expect(archivedScout.archived).toBe(true);
    expect(archivedScout.version).toBe(2);

    const revisionsOf = (m: SystemMessagePage['messages'][number]) =>
      ((m.details as { revisions?: RevisionSummary[] } | undefined)?.revisions ?? []);
    const sys = h.readView('system.messages', {}) as SystemMessagePage;
    const createNotice = sys.messages.find(m => m.kind === 'organization.changed' && revisionsOf(m).some(r => r.subject.id === 'scout' && r.version === 1))!;
    const archiveNotice = sys.messages.find(m => m.kind === 'organization.changed' && revisionsOf(m).some(r => r.subject.id === 'scout' && r.version === 2))!;
    expect(createNotice).toMatchObject({ kind: 'organization.changed' });
    expect(revisionsOf(archiveNotice)[0]).toMatchObject({ subject: { kind: 'role', id: 'scout' }, version: 2, previousVersion: 1 });
    const createInboxRow = h.db
      .prepare("SELECT commit_sequence, value_json FROM current_rows WHERE domain='owner-inbox.item' AND id=?")
      .get(createNotice.itemId) as { commit_sequence: number; value_json: string };
    expect(createInboxRow.commit_sequence).toBe(createNoticeCommit);
    expect(JSON.parse(createInboxRow.value_json)).toMatchObject({
      scope: 'world',
      visibility: 'world',
      kind: 'organization.changed',
    });
    expect(h.readRevision({ kind: 'role', id: 'scout' }, 2).state.archived).toBe(true);
  });
});
