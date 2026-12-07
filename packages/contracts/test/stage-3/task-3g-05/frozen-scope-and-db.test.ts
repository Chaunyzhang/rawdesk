import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '@rawdesk/contracts/base';
import { expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
import { fileURLToPath } from 'node:url';

const engineRequire = createRequire(new URL('../../../../../apps/engine/package.json', import.meta.url));
const { execute } = engineRequire('@rawdesk/command-runtime/execute') as {
  execute: (writer: unknown, command: unknown, caller: unknown, handler: unknown) => { status: string; result?: Record<string, unknown>; error?: Record<string, unknown> };
};
const { assignmentHandlers, workViews } = engineRequire('@rawdesk/command-runtime/assignment-commands') as {
  assignmentHandlers: (services: unknown) => Record<string, unknown>;
  workViews: (snap: unknown) => Record<string, (req: unknown) => Record<string, unknown>>;
};
const { organizationHandlers } = engineRequire('@rawdesk/command-runtime/organization-commands') as {
  organizationHandlers: (preset: unknown) => Record<string, unknown>;
};
const { accountHandlers } = engineRequire('@rawdesk/command-runtime/account-commands') as {
  accountHandlers: (ports: unknown) => Record<string, unknown>;
};
const { issueOwnerChallenge, ownerAuthorization } = engineRequire('@rawdesk/command-runtime/owner-authorize') as {
  issueOwnerChallenge: (writer: unknown, cmd: unknown, caller: unknown, ctrl: unknown, now?: () => number) => { status: string; result?: Record<string, unknown> };
  ownerAuthorization: (cmd: unknown, caller: unknown, ctrl: unknown, target: unknown, now?: () => number) => {
    consume: (tx: unknown, peer: unknown, expected: unknown, proof: unknown) => unknown;
  };
};
const { createBudgetPort } = engineRequire('@rawdesk/command-runtime/admit-round') as {
  createBudgetPort: () => {
    reserve: (tx: unknown, input: unknown) => { admitted: boolean; permit: { permitId: string; consumptionId: string; binding: Record<string, unknown> }; changes: { rows: unknown[] } };
    consumePermit: (tx: unknown, permit: unknown) => { rows: unknown[] };
    settle: (tx: unknown, consumptionId: string, terminal: unknown) => { rows: unknown[] };
    correct: (tx: unknown, reading: unknown) => { rows: unknown[] };
  };
};
const { ledgerId, readBudget, readLedger } = engineRequire('@rawdesk/budget/limits') as {
  ledgerId: (scope: Record<string, unknown>) => string;
  readBudget: (world: unknown, currency: string, params: Record<string, unknown>, snapshot: { watermark: number; rows: unknown[] }) => Record<string, unknown>;
  readLedger: (tx: unknown, scope: Record<string, unknown>) => { value: Record<string, unknown> };
};
const { assignOccupant } = engineRequire('@rawdesk/occupancy/attempt') as {
  assignOccupant: (tx: unknown, role: unknown, settings: Record<string, unknown>, version: number) => { rows: unknown[] };
};
const { registerAccount } = engineRequire('@rawdesk/occupancy/accounts') as {
  registerAccount: (tx: unknown, reg: Record<string, unknown>) => { result: { accountRef: string }; changes: { rows: unknown[] } };
};
const { worldAddressFor } = engineRequire('@rawdesk/organization/preset') as {
  worldAddressFor: (req: unknown, caller: unknown) => { deviceId: string; instanceId: string; worldId: string };
};
const { loadWorldPresetDirectory } = engineRequire('@rawdesk/organization/world-preset') as {
  loadWorldPresetDirectory: (dir: string, id: string) => Record<string, unknown>;
};
const { openWorldDatabase, worldSchemaVersion, watermark } = engineRequire('@rawdesk/sqlite-store/world-db') as {
  openWorldDatabase: (opts: { path: string; world: unknown }) => DatabaseSync;
  worldSchemaVersion: number;
  watermark: (db: DatabaseSync) => number;
};
const { worldTransactions } = engineRequire('@rawdesk/sqlite-store/writer') as {
  worldTransactions: (db: DatabaseSync, world: unknown) => {
    commit: (cmd: unknown, caller: unknown, fn: (tx: { apply: (c: unknown) => void; commitSequence: number; world: { deviceId: string; instanceId: string; worldId: string }; readRow: (ref: { domain: string; id: string }) => { version: number; value: Record<string, unknown> } | undefined }) => unknown) => { error?: unknown };
  };
};
const { mailHandlers } = engineRequire(join(repoRoot, 'apps/engine/target/src/runtime/mail-routes.js')) as {
  mailHandlers: (presets: string, world: unknown) => (method: string) => unknown;
};
const { readWorldView } = engineRequire(join(repoRoot, 'apps/engine/target/src/runtime/world-views.js')) as {
  readWorldView: (db: DatabaseSync, tx: unknown, opts: { caller: unknown; trustedOwner: boolean; request: Record<string, unknown> }) => Record<string, unknown>;
};
const { nextMailSelection } = engineRequire(join(repoRoot, 'apps/engine/target/src/execution/wake.js')) as {
  nextMailSelection: (db: DatabaseSync, tx: unknown, role: unknown) => { scope: Record<string, unknown>; workspace: Record<string, unknown> } | undefined;
};
const { canCarryScopeCredentials } = engineRequire(join(repoRoot, 'apps/engine/target/src/execution/peer-grants.js')) as {
  canCarryScopeCredentials: (tx: unknown, scope: Record<string, unknown>) => boolean;
};
const { reviewOperation } = engineRequire(join(repoRoot, 'packages/system-integrations/target/src/native-owner/review.js')) as {
  reviewOperation: (config: string, controlId: string, raw: string, details: string, detailsHash: string, binding: string, bindingHash: string) => { expiry: number; prompt: string };
};

const presetsDir = join(repoRoot, 'presets');

it('supports no-arg seat reads, rejects invalid scopes without writes, handles world mail to node roles and worker provenance', () => {
  const source = { deviceId: 'mac', instanceId: 'g05-flow' };
  const caller = { source, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const office = { ownerDeviceId: source.deviceId, rootId: 'office', relativePath: '.' };
  const rootA = { ownerDeviceId: source.deviceId, rootId: 'root-a', relativePath: '.' };
  const rootB = { ownerDeviceId: source.deviceId, rootId: 'root-b', relativePath: '.' };
  const createWorldCmd = {
    protocolMajor: 1, commandId: 'create-world', method: 'organization.create', target: source,
    params: { presetId: 'default', workspace: office },
  };
  const world = worldAddressFor(createWorldCmd, caller);
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const preset = loadWorldPresetDirectory(presetsDir, 'default');
    const org = organizationHandlers(preset);
    const writer = worldTransactions(db, world);
    const createdWorld = execute(writer, createWorldCmd, caller, org['organization.create']);
    expect(createdWorld.status).toBe('applied');
    const mail = mailHandlers(presetsDir, world);
    const nodeA = { scope: 'node' as const, worldId: world.worldId, scopeId: 'nodeA' };
    const nodeB = { scope: 'node' as const, worldId: world.worldId, scopeId: 'nodeB' };
    const editor = { ...world, roleId: 'editor-1' };

    expect(execute(writer, {
      protocolMajor: 1, commandId: 'n-a', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'node', id: 'nodeA', displayName: 'NodeA', executionScope: nodeA },
    }, caller, mail('organization.create')).status).toBe('applied');
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'n-a-roots', method: 'organization.update', target: world, expectedVersion: 1,
      params: { subject: { kind: 'node', id: 'nodeA' }, changes: { roots: { preferredRoot: rootA, roots: [{ kind: 'folder', workspace: rootA }] } } },
    }, caller, mail('organization.update')).status).toBe('applied');
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'n-b', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'node', id: 'nodeB', displayName: 'NodeB', executionScope: nodeB },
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
    expect(view('conversation.read', { conversationId: 'owner/' + editor.roleId }, editor)).toMatchObject({ result: { messages: expect.any(Array) } });
    expect(readBudget(world, 'USD', {}, { watermark: watermark(db), rows: [] })).toMatchObject({ world: { scope: { kind: 'world', scopeId: world.worldId } } });

    // Explicit wrong scopes produce INVALID_ARGUMENT with zero DB changes
    const state = db.prepare('SELECT commit_sequence, (SELECT count(*) FROM current_rows) AS rows FROM world_state');
    const beforeWrong = state.get();
    for (const bad of [
      { businessId: 'nodeA' },
      { scope: 'business', worldId: world.worldId, businessId: 'nodeA' },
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
      params: { presetRoleKey: 'pm', displayName: 'TmpWorker' },
    }, caller, assign['organization.spawnWorker']);
    expect(spawned.status).toBe('applied');
    const workerRole = spawned.result!.role as { roleId: string };
    expect(spawned.result).toMatchObject({ ...nodeA, initiatorRole: editor, commandId: 'spawn-cmd' });
    const rev1 = JSON.parse(String(db.prepare("SELECT value_json FROM current_rows WHERE domain='organization.revision' AND id=?").get(JSON.stringify(['role', workerRole.roleId, 1]))!.value_json));
    expect(rev1.summary).toMatchObject({ version: 1, subject: { kind: 'role', id: workerRole.roleId } });
    expect(Number(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='owner-inbox.item' AND value_json ->> '$.kind'='organization.changed'").get()?.n))
      .toBe(noticeCountBefore);

    // World mail sent to node-appointed editor wakes in 'world' scope (office workspace), with no node credentials
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'world-mail', method: 'conversation.send', target: world,
      params: { scope: 'world', worldId: world.worldId, conversationId: 'owner/' + editor.roleId, messageId: 'w-letter',
        body: 'World notice', recipients: [editor], workspace: office },
    }, caller, mail('conversation.send')).status).toBe('received');
    writer.commit({ protocolMajor: 1, method: 'test.w', commandId: 'w-chk', target: world, params: {} }, caller, tx => {
      const sel = nextMailSelection(db, tx, editor);
      expect(sel?.scope).toEqual({ scope: 'world', worldId: world.worldId });
      expect(sel?.workspace).toEqual(office);
      expect(canCarryScopeCredentials(tx, { scope: 'world', worldId: world.worldId })).toBe(false);
      return { status: 'applied', commandId: 'w-chk', commitSequence: tx.commitSequence, result: {} };
    });

    // Cross-node org edit preserves historical order, worktree and budget ledger on nodeA; cleared mail keeps frozen nodeA billing
    const budget = createBudgetPort();
    writer.commit({ protocolMajor: 1, method: 'test.seed', commandId: 'seed-a', target: world, params: {} }, caller, tx => {
      const reg = registerAccount(tx, { execution: source, driverId: 'codex', configRef: 'c1', authMode: 'apiKey' });
      tx.apply(reg.changes);
      tx.apply(assignOccupant(tx, editor, {
        execution: source, ...nodeA, accountRef: reg.result.accountRef, accountConfigVersion: '1',
        accountWindowIds: [], model: 'm1', driverVersion: '1', settingsVersion: '1', relationVersion: 1,
        grantVersion: 0, ruleVersion: 0, sessionId: 'sess-a',
      }, 0));
      return { status: 'applied', commandId: 'seed-a', commitSequence: tx.commitSequence, result: {} };
    });
    const dispatched = execute(writer, {
      protocolMajor: 1, commandId: 'offer-a', method: 'assignments.dispatch', target: { ...world, roleId: 'raw' },
      params: { ...nodeA, offeredTo: editor, conversationId: 'offer-chat', messageId: 'm-offer', body: 'Do A', workspace: rootA },
    }, caller, assign['assignments.dispatch']);
    expect(dispatched.status).toBe('applied');
    const assignmentId = (dispatched.result!.assignment as { assignmentId: string }).assignmentId;
    writer.commit({ protocolMajor: 1, method: 'test.tree', commandId: 'tree-a', target: world, params: {} }, caller, tx => {
      tx.apply({ rows: [{ ref: { domain: 'workspaces.worktree', id: 'wt-a' }, expectedVersion: 0, next: { version: 1, value: {
        worktreeId: 'wt-a', assignmentId, worker: editor, state: 'active', version: 1, baseCommit: '1'.repeat(40),
        holder: world, repository: { workspace: rootA, volumeId: 'v', fileId: 'f' }, checkout: { workspace: rootA, volumeId: 'v', fileId: 'f2' },
      } } }] });
      const regAcc = String((tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value as { accountRef: string }).accountRef);
      const round = { role: editor, occupancyGeneration: 1, sessionId: 'sess-a', roundId: 'r-a', attemptId: 'att-a' };
      const binding = {
        round, ...nodeA, relationVersion: 1, execution: source, accountRef: regAcc, accountConfigVersion: '1',
        accountWindowIds: [], model: 'm1', driverVersion: '1', settingsVersion: '1', ruleVersion: 0, grantVersion: 0,
      };
      const res = budget.reserve(tx, {
        binding, intentId: 'int-a', currency: 'USD', estimatedMicros: 30, windows: [],
        basis: { kind: 'estimated', sourceRef: 'e', observedAtMs: 1 },
      });
      expect(res.admitted).toBe(true);
      tx.apply(res.changes);
      tx.apply(budget.consumePermit(tx, res.permit));
      tx.apply(budget.settle(tx, res.permit.consumptionId, {
        kind: 'driver.terminal', state: 'completed', sourceRef: 'term-a',
        header: { protocolMajor: 1, sender: source, receiver: source, engineLaunchId: 'e', connectionGeneration: 1, requestId: 'q1' },
        target: { round, vendorSessionId: 'v1', vendorConnectionGeneration: 1 },
        reading: { consumptionId: res.permit.consumptionId, sourceId: 'term-a', model: 'm1', tokens: { input: 10 },
          basis: { kind: 'reported', sourceRef: 'term-a', observedAtMs: 2 } },
      }));
      return { status: 'applied', commandId: 'tree-a', commitSequence: tx.commitSequence, result: {} };
    });

    // Move editor across nodes: nodeA -> nodeB
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'move-ed', method: 'organization.update', target: world, expectedVersion: 1,
      params: { subject: { kind: 'role', id: editor.roleId }, changes: { executionScope: nodeB } },
    }, caller, mail('organization.update')).status).toBe('applied');

    // Physically clear conversation envelopes for that assignment (simulate mail deletion)
    db.prepare("DELETE FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery')").run();

    // Late usage correction and read on cleared assignment still settle to frozen nodeA + world (not world-only!)
    writer.commit({ protocolMajor: 1, method: 'test.afterClear', commandId: 'clear-chk', target: world, params: {} }, caller, tx => {
      tx.apply(budget.correct(tx, {
        consumptionId: String((tx.readRow({ domain: 'budget.reservation', id: 'int-a' })!.value as { permit: { consumptionId: string } }).permit.consumptionId),
        sourceId: 'late-amend', model: 'm1', tokens: { input: 20 }, basis: { kind: 'reported', sourceRef: 'late-amend', observedAtMs: 9 },
      }));
      const nodeVal = readLedger(tx, { kind: 'node', scopeId: 'nodeA', currency: 'USD' }).value;
      const worldVal = readLedger(tx, { kind: 'world', scopeId: world.worldId, currency: 'USD' }).value;
      expect(nodeVal.used).toBe(30);
      expect(nodeVal.correction).toBe(0);
      expect(worldVal.used).toBe(30);
      const order = JSON.parse(String(db.prepare("SELECT value_json FROM current_rows WHERE domain='assignments.assignment' AND id=?").get(assignmentId)!.value_json));
      expect(order).toMatchObject({ ...nodeA, workspace: rootA });
      const wt = JSON.parse(String(db.prepare("SELECT value_json FROM current_rows WHERE domain='workspaces.worktree' AND id='wt-a'").get()!.value_json));
      expect(wt.assignmentId).toBe(assignmentId);
      expect(wt.checkout.workspace).toEqual(rootA);
      return { status: 'applied', commandId: 'clear-chk', commitSequence: tx.commitSequence, result: {} };
    });

    void readBudget;
    void watermark;
    void workViews;
    void accountHandlers;
  } finally {
    db.close();
  }
});

it('keeps non-empty old v17 DB bytes unchanged, validates fresh empty path, and rejects bad persistent rows and legacy signatures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'g05-v17-db-'));
  const oldPath = join(dir, 'old-v17.sqlite');
  const freshPath = join(dir, 'fresh-empty.sqlite');
  const source = { deviceId: 'mac', instanceId: 'g05-db' };
  const world = { ...source, worldId: 'w-db' };
  const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

  try {
    const legacy = new DatabaseSync(oldPath);
    legacy.exec("PRAGMA user_version = 17; CREATE TABLE current_rows(domain TEXT, id TEXT, version INTEGER, value_json TEXT, commit_sequence INTEGER); INSERT INTO current_rows VALUES('organization.business','b1',1,'{}',1);");
    legacy.close();
    const digestBefore = sha(oldPath);
    let openError: unknown;
    try { openWorldDatabase({ path: oldPath, world }); }
    catch (err) { openError = err; }
    expect(String(openError)).toMatch(/17/);
    expect(String(openError)).toContain(String(worldSchemaVersion));
    expect(sha(oldPath)).toBe(digestBefore);

    const db = openWorldDatabase({ path: freshPath, world });
    try {
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(worldSchemaVersion);
      const role = { ...world, roleId: 'ed' };
      const ins = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,1)');
      const recordBadApproval = (actionScope: object, itemScope: object) => {
        const id = randomUUID();
        ins.run('approvals.action', id, JSON.stringify({ binding: { actionId: id, execution: source, mailbox: { role, messageId: 'm', conversationId: 'c' }, ...actionScope, request: { kind: 'session', connectionId: 's', requestId: id } } }));
        ins.run('owner-inbox.item', 'i-' + id, JSON.stringify({ itemId: 'i-' + id, kind: 'approval', sourceId: id, conversationId: 'c', sourceRole: role, ...itemScope }));
        ins.run('approvals.approval', 'a-' + id, JSON.stringify({ approvalId: 'a-' + id, actionId: id, itemId: 'i-' + id, state: 'pending' }));
      };
      for (const bad of [
        [{ businessId: 'b1' }, { businessId: 'b1' }],
        [{ scope: 'world', worldId: world.worldId, scopeId: 'x' }, { scope: 'world', worldId: world.worldId }],
        [{ scope: 'node', worldId: 'other-world', scopeId: 'x' }, { scope: 'node', worldId: 'other-world', scopeId: 'x' }],
        [{ scope: 'node', worldId: world.worldId }, { scope: 'node', worldId: world.worldId }],
      ] as const) {
        expect(() => recordBadApproval(bad[0], bad[1])).toThrow(/approval does not match original action and inbox item/);
      }
    } finally {
      db.close();
    }

    // Legacy owner challenge targets & signatures are rejected across both JS & review layers.
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const control = { address: source, controlId: 'ctrl', publicKey };
    const cfg = JSON.stringify({ address: source, mode: 'world', kind: 'test' });
    for (const [op, targetId, params, binding] of [
      ['approvals.approve', 'card', { approvalId: 'card', actionId: 'act', bindingDigest: createHash('sha256').update('{}').digest('hex') }, canonicalJson({ actionId: 'act', execution: source, mailbox: { role: { ...world, roleId: 'ed' }, conversationId: 'c', messageId: 'm' }, originalAction: { round: { role: { ...world, roleId: 'ed' }, occupancyGeneration: 1, sessionId: 's', roundId: 'r', attemptId: 'a' }, holder: source, sourceId: 'x', commandId: 'y', causeId: 'z', settingsVersion: '1', originalRef: 'o' }, businessId: 'legacy' })],
      ['budget.setLimit', 'budget.limit:business:legacy', { limit: { scope: { kind: 'business', scopeId: 'legacy', currency: 'USD' }, limit: 100 } }, ''],
    ] as const) {
      const details = canonicalJson({ method: op, target: world, expectedVersion: 0, params });
      const bHash = createHash('sha256').update(binding).digest('hex');
      const finalDetails = op === 'approvals.approve'
        ? canonicalJson({ method: op, target: world, expectedVersion: 0, params: { ...params, bindingDigest: bHash } })
        : details;
      const dHash = createHash('sha256').update(finalDetails).digest('hex');
      const challenge = { world, controlId: 'ctrl', challengeId: 'c1', expiresAtMs: 9999999999999,
        request: { operation: op, targetId, targetVersion: 0, operationDigest: dHash } };
      expect(() => reviewOperation(cfg, 'ctrl', JSON.stringify(challenge), finalDetails, dHash, binding, bHash)).toThrow();
    }
    void ownerAuthorization;
    void issueOwnerChallenge;
    void ledgerId;
    void execute;
    void sign;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
