import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const engineRequire = createRequire(new URL('../../../../apps/engine/package.json', import.meta.url));
const { execute } = engineRequire('@rawdesk/command-runtime/execute') as {
  execute: (writer: unknown, command: unknown, caller: unknown, handler: unknown) => { status: string; result?: Record<string, unknown>; error?: Record<string, unknown> };
};
const { assignmentHandlers } = engineRequire('@rawdesk/command-runtime/assignment-commands') as {
  assignmentHandlers: (services: unknown) => Record<string, unknown>;
};
const { organizationHandlers } = engineRequire('@rawdesk/command-runtime/organization-commands') as {
  organizationHandlers: () => Record<string, unknown>;
};
const { accountHandlers } = engineRequire('@rawdesk/command-runtime/account-commands') as {
  accountHandlers: (ports: unknown) => Record<string, unknown>;
};
const { readBudget } = engineRequire('@rawdesk/budget/limits') as {
  readBudget: (world: unknown, currency: string, params: Record<string, unknown>, snapshot: { watermark: number; rows: unknown[] }) => Record<string, unknown>;
};
const { assignOccupant } = engineRequire('@rawdesk/occupancy/attempt') as {
  assignOccupant: (tx: unknown, role: unknown, settings: Record<string, unknown>, version: number) => { rows: unknown[] };
};
const { registerAccount } = engineRequire('@rawdesk/occupancy/accounts') as {
  registerAccount: (tx: unknown, reg: Record<string, unknown>) => { result: { accountRef: string }; changes: { rows: unknown[] } };
};
const { worldAddressFor } = engineRequire('@rawdesk/organization/world') as {
  worldAddressFor: (req: unknown, caller: unknown) => { deviceId: string; instanceId: string; worldId: string };
};
const { companyLikeApplySteps, companyLikeIds } = engineRequire('@rawdesk/organization/fixtures/company-like') as {
  companyLikeApplySteps: () => unknown[];
  companyLikeIds: (worldId: string, requestId: string) => { coordinatorId: string };
};
const { openWorldDatabase, watermark } = engineRequire('@rawdesk/sqlite-store/world-db') as {
  openWorldDatabase: (opts: { path: string; world: unknown }) => DatabaseSync;
  watermark: (db: DatabaseSync) => number;
};
const { worldTransactions } = engineRequire('@rawdesk/sqlite-store/writer') as {
  worldTransactions: (db: DatabaseSync, world: unknown) => {
    commit: (cmd: unknown, caller: unknown, fn: (tx: { apply: (c: unknown) => void; commitSequence: number; world: { deviceId: string; instanceId: string; worldId: string }; readRow: (ref: { domain: string; id: string }) => { version: number; value: Record<string, unknown> } | undefined }) => unknown) => { error?: unknown };
  };
};
const { mailHandlers } = engineRequire(join(repoRoot, 'apps/engine/target/src/runtime/mail-routes.js')) as {
  mailHandlers: (world: unknown) => (method: string) => unknown;
};
const { readWorldView } = engineRequire(join(repoRoot, 'apps/engine/target/src/runtime/world-views.js')) as {
  readWorldView: (db: DatabaseSync, tx: unknown, opts: { caller: unknown; trustedOwner: boolean; request: Record<string, unknown> }) => Record<string, unknown>;
};
const { assignmentSettings } = engineRequire(join(repoRoot, 'apps/engine/target/src/execution/round-config.js')) as {
  assignmentSettings: (options: unknown, world: unknown, db?: DatabaseSync) => unknown;
};
const { nextMailSelection } = engineRequire(join(repoRoot, 'apps/engine/target/src/execution/wake.js')) as {
  nextMailSelection: (db: DatabaseSync, tx: unknown, role: unknown) => { scope: Record<string, unknown>; workspace: Record<string, unknown> } | undefined;
};
const { canCarryScopeCredentials } = engineRequire(join(repoRoot, 'apps/engine/target/src/execution/peer-grants.js')) as {
  canCarryScopeCredentials: (tx: unknown, scope: Record<string, unknown>) => boolean;
};

it('supports no-arg seat reads, rejects invalid scopes without writes, handles world mail to node roles and worker provenance', async () => {
  const source = { deviceId: 'mac', instanceId: 'g05-flow' };
  const caller = { source, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const cfgDir = mkdtempSync(join(tmpdir(), 'g05-cfg-'));
  const office = { ownerDeviceId: source.deviceId, rootId: 'office', relativePath: '.' };
  const rootA = { ownerDeviceId: source.deviceId, rootId: 'root-a', relativePath: '.' };
  const rootB = { ownerDeviceId: source.deviceId, rootId: 'root-b', relativePath: '.' };
  const createWorldCmd = {
    protocolMajor: 1, commandId: 'create-world', method: 'organization.create', target: source,
    params: { workspace: office },
  };
  const world = worldAddressFor(createWorldCmd, caller);
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const org = organizationHandlers();
    const writer = worldTransactions(db, world);
    const createdWorld = execute(writer, createWorldCmd, caller, org['organization.create']);
    expect(createdWorld.status).toBe('applied');
    const mail = mailHandlers(world);
    const applyRequestId = 'g05-frozen-org';
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'apply-company', method: 'organization.apply', target: world,
      params: { requestId: applyRequestId, steps: companyLikeApplySteps() },
    }, caller, mail('organization.apply')).status).toBe('applied');
    const pmRoleId = companyLikeIds(world.worldId, applyRequestId).coordinatorId;
    const nodeA = { scope: 'node' as const, worldId: world.worldId, scopeId: 'nodeA' };
    const nodeB = { scope: 'node' as const, worldId: world.worldId, scopeId: 'nodeB' };
    const editor = { ...world, roleId: 'editor-1' };

    expect(execute(writer, {
      protocolMajor: 1, commandId: 'n-a', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'node', id: 'nodeA', displayName: 'NodeA', carriesBudget: true, carriesCredentials: true, executionScope: nodeA },
    }, caller, mail('organization.create')).status).toBe('applied');
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'n-a-roots', method: 'organization.update', target: world, expectedVersion: 1,
      params: { subject: { kind: 'node', id: 'nodeA' }, changes: { roots: { preferredRoot: rootA, roots: [{ kind: 'folder', workspace: rootA }] } } },
    }, caller, mail('organization.update')).status).toBe('applied');
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'n-b', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'node', id: 'nodeB', displayName: 'NodeB', carriesBudget: true, carriesCredentials: true, executionScope: nodeB },
    }, caller, mail('organization.create')).status).toBe('applied');
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'n-b-roots', method: 'organization.update', target: world, expectedVersion: 1,
      params: { subject: { kind: 'node', id: 'nodeB' }, changes: { roots: { preferredRoot: rootB, roots: [{ kind: 'folder', workspace: rootB }] } } },
    }, caller, mail('organization.update')).status).toBe('applied');
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'r-ed', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'role', id: editor.roleId, displayName: 'Editor1', executionScope: nodeA },
    }, caller, mail('organization.create')).status).toBe('applied');

    // No-arg current-seat reads
    const view = (method: string, params: Record<string, unknown> = {}, target = world) => writer.commit(
      { protocolMajor: 1, method: 'test.view', commandId: randomUUID(), target: world, params: {} }, caller,
      tx => ({ status: 'applied', commandId: 'v', commitSequence: tx.commitSequence,
        result: readWorldView(db, tx, { caller, trustedOwner: true, request: { protocolMajor: 1, commandId: randomUUID(), method, target, params } }) }),
    );
    expect(view('inbox.list')).toMatchObject({ result: { items: expect.any(Array) } });
    expect(view('conversation.read', { conversationId: 'owner/' + editor.roleId }, editor)).toMatchObject({ result: { entries: expect.any(Array) } });
    expect(readBudget(world, 'USD', {}, { watermark: watermark(db), rows: [] })).toMatchObject({ world: { scope: { kind: 'world', scopeId: world.worldId } } });

    // Explicit wrong scopes produce INVALID_ARGUMENT with zero DB changes
    const state = db.prepare('SELECT commit_sequence, (SELECT count(*) FROM current_rows) AS rows FROM world_state');
    const beforeWrong = state.get();
    for (const bad of [
      { scope: 'world', worldId: 'wrong-world' },
      { scope: 'world', worldId: world.worldId, scopeId: 'extra' },
      { scope: 'node', worldId: world.worldId },
    ]) {
      expect(execute(writer, {
        protocolMajor: 1, commandId: randomUUID(), method: 'conversation.send', target: world,
        params: { ...bad, conversationId: 'owner/' + editor.roleId, messageId: randomUUID(), body: 'x', recipients: [editor], workspace: office },
      }, caller, mail('conversation.send'))).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
    }
    expect(state.get()).toEqual(beforeWrong);

    // Spawn worker from editor: writes organization.revision v1 with NO organization.changed notification
    const noticeCountBefore = Number(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='owner-inbox.item' AND value_json ->> '$.kind'='organization.changed'").get()?.n);
    const assign = assignmentHandlers({
      settingsFor: (_tx: unknown, _w: unknown, deviceId: string) => ({
        execution: { deviceId, instanceId: source.instanceId }, accountRef: 'acc-1', accountConfigVersion: '1',
        accountWindowIds: [], model: 'm1', driverVersion: '1', settingsVersion: '1', relationVersion: 1, grantVersion: 0, ruleVersion: 0,
      }),
      sessions: { revoke: () => ({ rows: [] }) },
      artifacts: { registered: () => [] },
    });
    const spawned = execute(writer, {
      protocolMajor: 1, commandId: 'spawn-cmd', method: 'organization.spawnWorker', target: editor,
      params: { baseRoleId: pmRoleId, displayName: 'TmpWorker' },
    }, caller, assign['organization.spawnWorker']);
    expect(spawned.status).toBe('applied');
    const workerRole = spawned.result!.role as { roleId: string };
    expect(spawned.result).toMatchObject({ ...nodeA, initiatorRole: editor, commandId: 'spawn-cmd' });
    const rev1 = JSON.parse(String(db.prepare("SELECT value_json FROM current_rows WHERE domain='organization.revision' AND id=?").get(JSON.stringify(['role', workerRole.roleId, 1]))!.value_json));
    expect(rev1.summary).toMatchObject({ version: 1, subject: { kind: 'role', id: workerRole.roleId } });
    expect(Number(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='owner-inbox.item' AND value_json ->> '$.kind'='organization.changed'").get()?.n))
      .toBe(noticeCountBefore);

    // Seat scope inheritance ignores mismatched session scopes + cross-role U20 + real assignmentSettings ignoring stale occupancy without session
    const seenCreators: unknown[] = [];
    const assignWithCreator = assignmentHandlers({
      settingsFor: (_tx: unknown, _w: unknown, deviceId: string, _req: unknown, creator: unknown) => {
        seenCreators.push(creator);
        return {
          execution: { deviceId, instanceId: source.instanceId }, accountRef: 'acc-1', accountConfigVersion: '1',
          accountWindowIds: [], model: 'm1', driverVersion: '1', settingsVersion: '1', relationVersion: 1, grantVersion: 0, ruleVersion: 0,
        };
      },
      sessions: { revoke: () => ({ rows: [] }) },
      artifacts: { registered: () => [] },
    });
    const worldScopeObj = { scope: 'world' as const, worldId: world.worldId };
    const ceo = { ...world, roleId: 'ceo-spawn' };
    const editorSpawn = { ...world, roleId: 'editor-spawn' };
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'c-ceo', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'role', id: ceo.roleId, displayName: 'CEO', executionScope: worldScopeObj },
    }, caller, mail('organization.create')).status).toBe('applied');
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'c-eds', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'role', id: editorSpawn.roleId, displayName: 'EdSpawn', executionScope: nodeA },
    }, caller, mail('organization.create')).status).toBe('applied');

    const edWorldSession = {
      role: editor, occupancyGeneration: 1, sessionId: 'ed-world', issuedAtMs: 1,
      tree: { root: office }, ...worldScopeObj,
    };
    const fromEdWorld = execute(writer, {
      protocolMajor: 1, commandId: 'sp-ed-world', method: 'organization.spawnWorker', target: editor,
      params: { baseRoleId: pmRoleId, displayName: 'EdWorldWorker' },
    }, { source, principal: 'role', subjectId: editor.roleId, sourceGeneration: 1, session: edWorldSession }, assignWithCreator['organization.spawnWorker']);
    expect(fromEdWorld.status).toBe('applied');
    expect(fromEdWorld.result).toMatchObject(nodeA);

    const ceoNodeSession = {
      role: ceo, occupancyGeneration: 1, sessionId: 'ceo-node', issuedAtMs: 1,
      tree: { root: rootA }, ...nodeA,
    };
    const fromCeoNode = execute(writer, {
      protocolMajor: 1, commandId: 'sp-ceo-node', method: 'organization.spawnWorker', target: ceo,
      params: { baseRoleId: pmRoleId, displayName: 'CeoNodeWorker' },
    }, { source, principal: 'role', subjectId: ceo.roleId, sourceGeneration: 1, session: ceoNodeSession }, assignWithCreator['organization.spawnWorker']);
    expect(fromCeoNode.status).toBe('applied');
    expect(fromCeoNode.result).toMatchObject(worldScopeObj);
    expect(fromCeoNode.result).not.toHaveProperty('scopeId');

    // Cross-role U20: ceo running in 'world' session spawns under node-appointed editor -> keeps editor's nodeA while creator is ceo's world session
    const ceoWorldSession = {
      role: ceo, occupancyGeneration: 1, sessionId: 'ceo-world', issuedAtMs: 1,
      tree: { root: office }, ...worldScopeObj,
    };
    const crossRole = execute(writer, {
      protocolMajor: 1, commandId: 'sp-cross', method: 'organization.spawnWorker', target: editor,
      params: { baseRoleId: pmRoleId, displayName: 'CrossRoleWorker' },
    }, { source, principal: 'role', subjectId: ceo.roleId, sourceGeneration: 1, session: ceoWorldSession }, assignWithCreator['organization.spawnWorker']);
    expect(crossRole.status).toBe('applied');
    expect(crossRole.result).toMatchObject(nodeA);
    expect(seenCreators.at(-1)).toEqual(ceoWorldSession);

    // Real assignmentSettings without caller.session ignores stale 'world' occupancy on editorSpawn and uses appointed nodeA account
    let accNodeRef = '';
    let accWorldRef = '';
    writer.commit({ protocolMajor: 1, method: 'test.seedAccounts', commandId: 'seed-sp-reg', target: world, params: {} }, caller, tx => {
      const regNode = registerAccount(tx, { execution: source, driverId: 'codex', configRef: 'cfg-node', authMode: 'apiKey' });
      const regWorld = registerAccount(tx, { execution: source, driverId: 'codex', configRef: 'cfg-world', authMode: 'apiKey' });
      accNodeRef = regNode.result.accountRef;
      accWorldRef = regWorld.result.accountRef;
      tx.apply(regNode.changes);
      tx.apply(regWorld.changes);
      return { status: 'applied', commandId: 'seed-sp-reg', commitSequence: tx.commitSequence, result: {} };
    });
    const selectAccounts = accountHandlers({
      agentLogin(tx: { readRow(ref: { domain: string; id: string }): { value: Record<string, unknown> } | undefined }, _agent: unknown, _prev: unknown, loginRef?: string) {
        const account = loginRef ? tx.readRow({ domain: 'occupancy.account', id: loginRef })?.value as { registration?: unknown; accountRef?: string } | undefined : undefined;
        return account?.registration ? { registration: account.registration, accountRef: account.accountRef } : undefined;
      },
    });
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'bind-edspawn-node', method: 'occupancy.selectAgent', target: editorSpawn, expectedVersion: 0,
      params: { scope: nodeA, occupancyGeneration: 0, agent: { driverId: 'codex', execution: source }, loginRef: accNodeRef, model: 'm-node' },
    }, caller, selectAccounts['occupancy.selectAgent']).status).toBe('applied');
    writer.commit({ protocolMajor: 1, method: 'test.seedOcc', commandId: 'seed-sp-occ', target: world, params: {} }, caller, tx => {
      tx.apply(assignOccupant(tx, editorSpawn, {
        execution: source, ...worldScopeObj, accountRef: accWorldRef, accountConfigVersion: '1',
        accountWindowIds: [], model: 'm-world', driverVersion: '1', settingsVersion: '1', relationVersion: 1,
        grantVersion: 0, ruleVersion: 0, sessionId: 'stale-world',
      }, 0));
      return { status: 'applied', commandId: 'seed-sp-occ', commitSequence: tx.commitSequence, result: {} };
    });
    writeFileSync(join(cfgDir, 'execution.json'), JSON.stringify({
      accounts: {
        'cfg-node': { driverId: 'codex', executable: 'echo', configDir: cfgDir, model: 'm-node', accountRef: accNodeRef, accountConfigVersion: '1',
          driverVersion: '1', currency: 'USD', estimatedMicros: 10, estimateSource: 'e', windows: [] },
        'cfg-world': { driverId: 'codex', executable: 'echo', configDir: cfgDir, model: 'm-world', accountRef: accWorldRef, accountConfigVersion: '1',
          driverVersion: '1', currency: 'USD', estimatedMicros: 10, estimateSource: 'e', windows: [] },
      },
    }));
    const assignReal = assignmentHandlers({
      settingsFor: assignmentSettings({ endpoint: { instanceId: source.instanceId, instanceRoot: cfgDir }, instance: source }, world, db),
      sessions: { revoke: () => ({ rows: [] }) },
      artifacts: { registered: () => [] },
    });
    const appointedWorker = execute(writer, {
      protocolMajor: 1, commandId: 'sp-appointed', method: 'organization.spawnWorker', target: editorSpawn,
      params: { baseRoleId: pmRoleId, displayName: 'AppointedWorker' },
    }, caller, assignReal['organization.spawnWorker']);
    expect(appointedWorker).toMatchObject({ status: 'applied' });
    expect(appointedWorker.result).toMatchObject(nodeA);
    const appointedOcc = JSON.parse(String(db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id=?")
      .get((appointedWorker.result!.role as { roleId: string }).roleId)!.value_json));
    expect(appointedOcc).toMatchObject({ ...nodeA, accountRef: accNodeRef, model: 'm-node' });

    // World mail sent to node-appointed editor wakes in editor's nodeA seat scope (rootA workspace), not world/office
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'world-mail', method: 'conversation.send', target: world,
      params: { scope: 'world', worldId: world.worldId, conversationId: 'owner/' + editor.roleId, messageId: 'w-letter',
        body: 'World notice', recipients: [editor], workspace: office },
    }, caller, mail('conversation.send')).status).toBe('received');
    writer.commit({ protocolMajor: 1, method: 'test.w', commandId: 'w-chk', target: world, params: {} }, caller, tx => {
      const sel = nextMailSelection(db, tx, editor);
      expect(sel?.scope).toEqual(nodeA);
      expect(sel?.workspace).toEqual(rootA);
      expect(canCarryScopeCredentials(tx, nodeA)).toBe(true);
      expect(canCarryScopeCredentials(tx, worldScopeObj)).toBe(false);
      return { status: 'applied', commandId: 'w-chk', commitSequence: tx.commitSequence, result: {} };
    });
  } finally {
    db.close();
    rmSync(cfgDir, { recursive: true, force: true });
  }
});
