import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { organizationHandlers, organizationRevisionReaders } from '@rawdesk/command-runtime/organization-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type {
  ActivityEvent,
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
import { mailHandlers } from '../../../src/runtime/mail-routes.js';
import { readRoster } from '../../../src/runtime/world-runtime.js';
import { readWorldActivity, readWorldView } from '../../../src/runtime/world-views.js';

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
  let db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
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
    presets: '',
    buildId: build.buildId,
    build,
  };
  const mail = mailHandlers(undefined, world, officeRoot);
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
    db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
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

  const readRevision = (subject: { kind: 'world' | 'node' | 'role'; id: string }, version: number) =>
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

describe('Task-G04 world creation to live roster unit proofs (task-3g-04)', () => {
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
    expect(companyRoster.roles.map(r => r.address.roleId)).not.toContain('ceo');
  });

  it('persists editable RAW default text across reopen while rejecting RAW archive/mutation and legacy ceo reads', async () => {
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

    // Legacy 'ceo' subject/target is rejected or absent.
    expect(h.run('upd-ceo', 'organization.update', h.world, {
      subject: { kind: 'role', id: 'ceo' },
      changes: { displayName: 'LegacyCEO' },
    }, 0)).toMatchObject({
      status: 'failed',
      error: { code: 'NOT_FOUND', location: 'params.subject' },
    });
    expect(existsSync(join(h.dir, 'world.sqlite'))).toBe(true);

    h.reopen();
    const reopenedRoster = await h.readCurrentRoster();
    const rawAfter = reopenedRoster.structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === BUILTIN_RAW_ROLE_ID)!;
    expect(rawAfter.version).toBe(3);
    expect(rawAfter.values.responsibility).toBe('由老板直接定义的总控职责。');
    expect(rawAfter.settings?.prompt).toBe('新版 RAW 默认执行提示');
    expect(() => h.readActivity({ roleId: 'ceo' })).not.toThrow();
    const actCeo = h.readActivity({ roleId: 'ceo' }) as { events: ActivityEvent[] };
    expect(actCeo.events).toEqual([]);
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
