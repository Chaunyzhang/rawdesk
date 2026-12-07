import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import type { RevisionSummary } from '@rawdesk/contracts/organization';
import { getValidator } from '@rawdesk/contracts/organization/validate';
import type { SystemMessagePage } from '@rawdesk/contracts/owner';
import {
  BUILTIN_RAW_DEFAULT_PROMPT,
  BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
  BUILTIN_RAW_DISPLAY_NAME,
  BUILTIN_RAW_OWNER_CONVERSATION_ID,
  BUILTIN_RAW_ROLE_ID,
  defaultWorldPreset,
  loadWorldPresetDirectory,
  presetConfigDocument,
  stablePresetObjectId,
  stampCreatedMember,
  type WorldPreset,
} from '@rawdesk/organization/world-preset';
import { worldAddressFor } from '@rawdesk/organization/preset';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { put } from '../../../src/execution/wake.js';
import { mailHandlers } from '../../../src/runtime/mail-routes.js';
import { readRoster } from '../../../src/runtime/world-runtime.js';
import { readWorldActivity, readWorldView } from '../../../src/runtime/world-views.js';

const presetsDir = fileURLToPath(new URL('../../../../../presets', import.meta.url));
const instance = { deviceId: 'dev-3g04', instanceId: 'inst-3g04' };
const owner: AuthenticatedCaller = {
  source: instance,
  principal: 'owner',
  subjectId: 'owner',
  sourceGeneration: 1,
};

const minimalZeroNodePreset: WorldPreset = {
  id: 'minimal-zero',
  version: 1,
  nodeKinds: [],
  budgetNodeKinds: [],
  credentialNodeKinds: [],
  nodes: [],
  roles: [],
  relations: [],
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

function createWorldHarness(preset: WorldPreset, seedPresetsDir = presetsDir) {
  const dir = mkdtempSync(join(tmpdir(), 'rd-3g04-unit-'));
  const officeRoot = join(dir, 'office');
  mkdirSync(officeRoot, { recursive: true });
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const createRequest: CreateWorldRequest = {
    protocolMajor: 1,
    commandId: 'create-' + preset.id,
    method: 'organization.create',
    target: instance,
    params: { presetId: preset.id, workspace },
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
    presets: seedPresetsDir,
    buildId: build.buildId,
    build,
  };
  const mail = mailHandlers(seedPresetsDir, world, officeRoot);
  const org = organizationHandlers(preset);
  let writer = worldTransactions(db, world);

  const handlerFor = (method: string) =>
    (org as Record<string, ReturnType<typeof organizationHandlers>[keyof ReturnType<typeof organizationHandlers>] | undefined>)[method] ??
    mail(method as Parameters<typeof mail>[0]);

  const run = (
    commandId: string,
    method: string,
    target: WireCommandEnvelope['target'],
    params: Record<string, unknown>,
    expectedVersion?: number,
    caller: AuthenticatedCaller = owner,
  ) => {
    const wire = {
      protocolMajor: 1 as const,
      commandId,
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
  it('creates company & minimal 0-node worlds, preserves RAW & overlay boundaries across reopen, and replays world creation identically', async () => {
    const companyPreset = loadWorldPresetDirectory(presetsDir, 'default');
    expect(companyPreset).toEqual(defaultWorldPreset);
    expect(companyPreset.rawOverlay?.contextHint).toBeTruthy();

    // Directory format reads role/rawOverlay copy strictly from roles/*.json and keeps presetConfigDocument aligned.
    const editedPresetsDir = mkdtempSync(join(tmpdir(), 'rd-3g04-presets-'));
    cleanup.push(() => rmSync(editedPresetsDir, { recursive: true, force: true }));
    cpSync(presetsDir, editedPresetsDir, { recursive: true });
    const updatedRawDoc = JSON.stringify({ key: 'raw', rawOverlay: { contextHint: '覆盖后的默认 RAW 提示' } });
    writeFileSync(join(editedPresetsDir, 'default/roles/raw.json'), updatedRawDoc);
    const updatedLeaderDoc = JSON.stringify({
      ...JSON.parse(readFileSync(join(editedPresetsDir, 'default/roles/leader.json'), 'utf8')),
      contextHint: '覆盖后的 Leader 提示',
    });
    writeFileSync(join(editedPresetsDir, 'default/roles/leader.json'), updatedLeaderDoc);
    const editedPreset = loadWorldPresetDirectory(editedPresetsDir, 'default');
    expect(editedPreset.rawOverlay?.contextHint).toBe('覆盖后的默认 RAW 提示');
    expect(editedPreset.roles.find(r => r.key === 'leader')?.contextHint).toBe('覆盖后的 Leader 提示');
    expect(presetConfigDocument(editedPresetsDir, 'default', '3', 'raw')).toBe(updatedRawDoc);
    expect(presetConfigDocument(editedPresetsDir, 'default', '3', 'leader')).toBe(updatedLeaderDoc);
    expect(presetConfigDocument(editedPresetsDir, 'default', '3')).toBe(
      readFileSync(join(editedPresetsDir, 'default/world.json'), 'utf8'),
    );

    const inlineRoleDir = join(editedPresetsDir, 'inline-role');
    mkdirSync(inlineRoleDir, { recursive: true });
    writeFileSync(join(inlineRoleDir, 'world.json'), JSON.stringify({ ...minimalZeroNodePreset, id: 'inline-role', roles: [{ key: 'x', displayName: 'X' }] }));
    expect(() => loadWorldPresetDirectory(editedPresetsDir, 'inline-role')).toThrow(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'preset.roles[0]' }),
    );
    const inlineOverlayDir = join(editedPresetsDir, 'inline-overlay');
    mkdirSync(inlineOverlayDir, { recursive: true });
    writeFileSync(join(inlineOverlayDir, 'world.json'), JSON.stringify({ ...minimalZeroNodePreset, id: 'inline-overlay', rawOverlay: { contextHint: 'bad' } }));
    expect(() => loadWorldPresetDirectory(editedPresetsDir, 'inline-overlay')).toThrow(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'preset.rawOverlay' }),
    );

    const company = createWorldHarness(companyPreset);
    const createdCompany = company.run('create-default', 'organization.create', instance, company.createRequest.params);
    expect(createdCompany).toMatchObject({ status: 'applied', result: { world: company.world, version: 1 } });
    const createdOrg = (createdCompany as unknown as { result: CreatedOrganization }).result;

    // Exact command replay yields identical CreatedOrganization receipt and never writes a second world.
    const replayCompany = execute(
      company.writer,
      company.createRequest,
      owner,
      organizationHandlers(companyPreset)['organization.create'],
    );
    expect(replayCompany).toEqual(createdCompany);
    expect(company.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='organization.world'").get()).toEqual({ n: 1 });
    expect(company.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='privacy.grant'").get()).toEqual({ n: 0 });

    // Confirm raw storage omitted retired world.roleIds / businessId and persisted installedPresets.
    const worldRow = JSON.parse(
      String(company.db.prepare("SELECT value_json FROM current_rows WHERE domain='organization.world' AND id=?").get(company.world.worldId)!.value_json),
    );
    expect(worldRow).not.toHaveProperty('roleIds');
    expect(worldRow).not.toHaveProperty('businessId');
    expect(worldRow.installedPresets).toEqual([
      { presetId: 'default', version: companyPreset.version, manifest: expect.objectContaining({ id: 'default', version: companyPreset.version }) },
    ]);
    expect(company.db.prepare("SELECT 1 FROM current_rows WHERE domain='organization.role' AND id='ceo'").get()).toBeUndefined();

    company.reopen();
    const companyRoster = await company.readCurrentRoster();
    expect(companyRoster.structure?.installedPresets).toEqual([
      { presetId: 'default', version: companyPreset.version, manifest: expect.objectContaining({ id: 'default', version: companyPreset.version }) },
    ]);

    const rawObjects = companyRoster.structure!.objects.filter(obj => obj.subject.kind === 'role' && obj.subject.id === BUILTIN_RAW_ROLE_ID);
    expect(rawObjects).toHaveLength(1);
    const rawObj = rawObjects[0]!;
    expect(rawObj.values).toMatchObject({
      displayName: BUILTIN_RAW_DISPLAY_NAME,
      executionScope: { scope: 'world', worldId: company.world.worldId },
      responsibility: BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
    });
    expect(rawObj.values.permissionTags).toBeUndefined();
    expect(rawObj.settings?.prompt).toBe(`${BUILTIN_RAW_DEFAULT_PROMPT}\n\n${companyPreset.rawOverlay!.contextHint}`);
    expect(rawObj.settings?.soul).toBeUndefined();
    expect(rawObj.provenance).toEqual({
      kind: 'role',
      roleId: BUILTIN_RAW_ROLE_ID,
      origin: 'builtin',
      owner: 'world',
      rawOverlay: {
        origin: 'preset',
        presetId: 'default',
        presetVersion: companyPreset.version,
        prompt: companyPreset.rawOverlay?.contextHint,
      },
    });

    const companyWorldObj = companyRoster.structure!.objects.find(obj => obj.subject.kind === 'world' && obj.subject.id === company.world.worldId)!;
    expect(companyWorldObj.provenance).toEqual({
      kind: 'world',
      worldId: company.world.worldId,
      builtinRawRoleId: BUILTIN_RAW_ROLE_ID,
      installedPresets: [{ presetId: 'default', version: companyPreset.version }],
    });

    const businessId = stablePresetObjectId(company.world.worldId, 'default', 'node', 'business');
    const businessObj = companyRoster.structure!.objects.find(obj => obj.subject.kind === 'node' && obj.subject.id === businessId)!;
    expect(businessObj.provenance).toEqual({
      kind: 'node',
      nodeId: businessId,
      origin: 'preset',
      presetId: 'default',
      presetVersion: companyPreset.version,
      nodeKind: 'business',
      nodeKey: 'business',
    });
    for (const roleDef of companyPreset.roles) {
      const roleId = stablePresetObjectId(company.world.worldId, 'default', 'role', roleDef.key);
      const roleObj = companyRoster.structure!.objects.find(obj => obj.subject.kind === 'role' && obj.subject.id === roleId)!;
      expect(roleObj.provenance).toEqual({
        kind: 'role',
        roleId,
        origin: 'preset',
        presetId: 'default',
        presetVersion: companyPreset.version,
        roleKey: roleDef.key,
      });
      expect(roleObj.values.permissionTags).toBeUndefined();
      expect(roleObj.settings?.prompt).toContain(roleDef.contextHint!);
      expect(roleObj.settings?.prompt).toContain(roleDef.escalationHint!);
    }
    const createdBySubject = new Map(createdOrg.structure!.objects.map(obj => [`${obj.subject.kind}:${obj.subject.id}`, obj]));
    for (const rosterObj of companyRoster.structure!.objects) {
      expect(createdBySubject.get(`${rosterObj.subject.kind}:${rosterObj.subject.id}`)).toEqual(rosterObj);
    }
    expect(createdOrg.structure!.installedPresets).toEqual(companyRoster.structure!.installedPresets);
    expect(createdOrg.structure!.relationProvenances).toEqual(companyRoster.structure!.relationProvenances);
    expect(companyRoster.roles.map(r => r.address.roleId)).toEqual(
      expect.arrayContaining([
        BUILTIN_RAW_ROLE_ID,
        stablePresetObjectId(company.world.worldId, 'default', 'role', 'leader'),
        stablePresetObjectId(company.world.worldId, 'default', 'role', 'pm'),
        stablePresetObjectId(company.world.worldId, 'default', 'role', 'worker'),
      ]),
    );
    expect(companyRoster.roles.map(r => r.address.roleId)).not.toContain('ceo');
    expect(companyRoster.structure!.relationProvenances).toHaveLength(3);

    // Minimal 0-node preset world has unique builtin RAW, 0 business nodes, 0 supervision edges, and NO company overlay.
    const minimal = createWorldHarness(minimalZeroNodePreset);
    const createdMinimal = minimal.run(minimal.createRequest.commandId, 'organization.create', instance, minimal.createRequest.params);
    expect(createdMinimal).toMatchObject({
      status: 'applied',
      result: { world: minimal.world, version: 1, roles: [{ address: { ...minimal.world, roleId: BUILTIN_RAW_ROLE_ID }, displayName: 'RAW' }] },
    });
    expect((createdMinimal as unknown as { result: CreatedOrganization }).result.structure?.relationProvenances).toBeUndefined();
    minimal.reopen();
    const minimalRoster = await minimal.readCurrentRoster();
    expect((createdMinimal as unknown as { result: CreatedOrganization }).result.structure?.objects.find(o => o.subject.id === BUILTIN_RAW_ROLE_ID)?.provenance)
      .toEqual(minimalRoster.structure?.objects.find(o => o.subject.id === BUILTIN_RAW_ROLE_ID)?.provenance);
    expect(minimalRoster.roles).toEqual([{ address: { ...minimal.world, roleId: BUILTIN_RAW_ROLE_ID }, displayName: BUILTIN_RAW_DISPLAY_NAME }]);
    expect(minimalRoster.structure?.objects.map(obj => obj.subject)).toEqual([
      { kind: 'role', id: BUILTIN_RAW_ROLE_ID },
      { kind: 'world', id: minimal.world.worldId },
    ]);
    const minRaw = minimalRoster.structure!.objects.find(obj => obj.subject.id === BUILTIN_RAW_ROLE_ID)!;
    expect(minRaw.settings?.soul).toBeUndefined();
    expect(minRaw.settings?.prompt).toBe(BUILTIN_RAW_DEFAULT_PROMPT);
    expect(minRaw.provenance).toEqual({
      kind: 'role',
      roleId: BUILTIN_RAW_ROLE_ID,
      origin: 'builtin',
      owner: 'world',
    });
    expect(minimalRoster.structure?.installedPresets).toEqual([
      { presetId: 'minimal-zero', version: 1, manifest: expect.objectContaining({ id: 'minimal-zero', version: 1 }) },
    ]);
    expect(minimalRoster.structure?.relationProvenances).toBeUndefined();
  });

  it('persists editable RAW default text across reopen while rejecting RAW archive/mutation, preset drops, and legacy ceo reads', async () => {
    const companyPreset = loadWorldPresetDirectory(presetsDir, 'default');
    const h = createWorldHarness(companyPreset);
    expect(h.run('create-default', 'organization.create', instance, h.createRequest.params).status).toBe('applied');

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
      { subject: rawSubject, settings: { prompt: '新版 RAW 默认执行提示', soul: companyPreset.rawOverlay!.contextHint } },
      2,
    );
    expect(revisedPrompt).toMatchObject({ status: 'applied', result: { subject: rawSubject, version: 3 } });

    // Archive RAW, rename RAW, widen RAW permissions/scope, or drop installedPresets via restoreVersion must all fail.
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
    const businessId = stablePresetObjectId(h.world.worldId, 'default', 'node', 'business');
    expect(h.run('scope-raw', 'organization.update', h.world, {
      subject: rawSubject,
      changes: { executionScope: { scope: 'business', worldId: h.world.worldId, businessId } },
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

    // Restoring previous.version on a world lacking revision rows must preserve installedPresets provenance via withProvenance.
    expect(h.run('restore-current-without-revision', 'organization.update', h.world, {
      subject: { kind: 'world', id: h.world.worldId },
      restoreVersion: 1,
    }, 1)).toMatchObject({ status: 'applied', result: { version: 2 } });
    // World version bumped to 2; keep world at v2 while verifying subsequent tampered revision without installedPresets is rejected.

    // Simulate a revision missing installedPresets and ensure world restore rejects dropping installedPresets.
    const worldRev1 = h.readRevision({ kind: 'world', id: h.world.worldId }, 2);
    const badRev = { ...worldRev1, state: { ...worldRev1.state, provenance: undefined } };
    h.writer.commit(
      { protocolMajor: 1, commandId: 'tamper-rev', method: 'fixture.rev', target: h.world, params: {} },
      owner,
      tx => {
        put(tx, { domain: 'organization.revision', id: JSON.stringify(['world', h.world.worldId, 99]) }, badRev);
        return { status: 'applied', commandId: 'tamper-rev', result: {}, commitSequence: tx.commitSequence };
      },
    );
    expect(h.run('restore-drop-preset', 'organization.update', h.world, {
      subject: { kind: 'world', id: h.world.worldId },
      restoreVersion: 99,
    }, 2)).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.restoreVersion.installedPresets' },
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
    expect(reopenedRoster.structure?.installedPresets).toHaveLength(1);
    expect(() => h.readActivity({ roleId: 'ceo' })).not.toThrow();
    const actCeo = h.readActivity({ roleId: 'ceo' }) as { events: ActivityEvent[] };
    expect(actCeo.events).toEqual([]);
  });

  it('creates and archives a world-root role on a minimal 0-node world, commits notices atomically, and keeps roster & system notices aligned after mail envelope deletion', async () => {
    const h = createWorldHarness(minimalZeroNodePreset);
    expect(h.run('create-minimal-zero', 'organization.create', instance, h.createRequest.params).status).toBe('applied');

    const worldScope = { scope: 'world' as const, worldId: h.world.worldId };
    const validateMemberParams = getValidator('#/definitions/CreateMemberParams');
    for (const [badInput, expectedLoc] of [
      [{ kind: 'node' as const, id: 'bad-node-1', displayName: 'Bad1', executionScope: worldScope, presetRoleKey: 'pm' }, 'params.presetRoleKey'],
      [{ kind: 'node' as const, id: 'bad-node-2', displayName: 'Bad2', executionScope: worldScope, permissionTags: ['read'] }, 'params.permissionTags'],
      [{ kind: 'node' as const, id: 'bad-node-3', displayName: 'Bad3', executionScope: worldScope, defaultRoot: h.workspace }, 'params.defaultRoot'],
      [{ kind: 'node' as const, id: 'bad-node-4', displayName: 'Bad4', executionScope: worldScope, selection: { accountRef: 'acc', driverId: 'codex', model: 'm' } }, 'params.selection'],
      [{ kind: 'role' as const, id: 'bad-role-1', displayName: 'BadR1', executionScope: worldScope, nodeKind: 'business' }, 'params.nodeKind'],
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
    expect(customObj.provenance).toEqual({
      kind: 'role',
      roleId: 'scout',
      origin: 'custom',
      presetId: 'minimal-zero',
      presetVersion: 1,
    });

    const archiveCustom = h.run('archive-custom', 'organization.archive', h.world, {
      subject: { kind: 'role', id: 'scout' },
    }, 1);
    expect(archiveCustom).toMatchObject({ status: 'applied', result: { subject: { kind: 'role', id: 'scout' }, version: 2 } });

    // Seed an organization notification mail envelope, then delete mail transport rows as post-settlement cleanup.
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
