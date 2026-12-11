import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { expect, onTestFinished } from 'vitest';
import { createBudgetPort, settleRound } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { skillVersionRef } from '@rawdesk/command-runtime/organization-ports';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { ExecutionScope, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { OpenRoundV2 } from '@rawdesk/contracts/driver';
import type { OrganizationRelation } from '@rawdesk/contracts/organization';
import type { RoundRef } from '@rawdesk/contracts/round';
import { grantRef } from '@rawdesk/privacy/grant';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { takeOpen, consumeOpenPermit, confirmTree } from '../../src/execution/dispatch.js';
import { interventionMailHandler, ingestInterventionReport } from '../../src/execution/intervene.js';
import { prepareRoleSession, settingsFor } from '../../src/execution/role-input.js';
import { nextMailSelection, prepareMailWake, put, refreshWake } from '../../src/execution/wake.js';
import { mailHandlers } from '../../src/server.js';

export const host = { deviceId: 'mac', instanceId: 'instance' };
export const world = { ...host, worldId: 'studio' };
export const ceo = { ...world, roleId: 'ceo' };
export const editor = { ...world, roleId: 'editor' };
export const owner = { source: host, subjectId: 'owner', principal: 'owner' as const, sourceGeneration: 1 };
export const global: ExecutionScope = { scope: 'world', worldId: world.worldId };
export const business = (scopeId: string): ExecutionScope => ({ scope: 'node', worldId: world.worldId, scopeId });
const root = (rootId: string): WorkspaceRef => ({ ownerDeviceId: host.deviceId, rootId, relativePath: '.' });
export const [office, studio, repo, shop] = ['office', 'studio', 'repo', 'shop'].map(root) as [WorkspaceRef, WorkspaceRef, WorkspaceRef, WorkspaceRef];
const roleSettings = { soul: '岗位人设', prompt: '岗位提示', skills: [{ packageId: 'notes', version: 'v1' }],
  configurations: [{ name: 'daily', roleDescription: '岗位说明' }],
  selectedConfiguration: 'daily' };
export const account = { accountRef: 'account', accountConfigVersion: 'v1', accountWindowIds: ['w'], model: 'base', execution: host,
  driverVersion: 'test', grantVersion: 0, ruleVersion: 0 };
const service = () => { throw new Error('No external service expected'); };

type PooledDb = {
  db: ReturnType<typeof openWorldDatabase>;
  rawClose: () => void;
  rawPrepare: ReturnType<typeof openWorldDatabase>['prepare'];
  rawExec: ReturnType<typeof openWorldDatabase>['exec'];
  schemaCount: number;
  resetSql: string;
  replaySeed?: () => void;
};

type SeedSnapshot = {
  rows: Array<{ domain: string; id: string; version: number; value_json: string; commit_sequence: number }>;
  receipts: Array<{
    world_id: string; source_device_id: string; principal: string; subject_id: string; source_generation: number;
    request_digest: string; request_json: string; caller_json: string; receipt_json: string; commit_sequence: number;
  }>;
};
type SerializableDatabase = ReturnType<typeof openWorldDatabase> & {
  serialize(dbName?: string): Uint8Array;
  deserialize(bytes: Uint8Array, dbName?: string): void;
};
let seededFixtureBytes: Uint8Array | undefined;
let cachedSchemaMeta: { schemaCount: number; resetSql: string } | undefined;
let seedSnapshot: SeedSnapshot | undefined;
const pooledFixtureDbs: PooledDb[] = [];

export function drainFixtureDbPool(): void {
  for (const entry of pooledFixtureDbs.splice(0)) {
    try { if (entry.db.isOpen) entry.rawClose(); } catch {}
  }
}

function createPooledDb(): { entry: PooledDb; preSeeded: boolean } {
  const preSeeded = seededFixtureBytes !== undefined;
  let db: ReturnType<typeof openWorldDatabase>;
  if (preSeeded) {
    db = new DatabaseSync(':memory:') as unknown as ReturnType<typeof openWorldDatabase>;
    (db as SerializableDatabase).deserialize(seededFixtureBytes!);
    db.exec('PRAGMA busy_timeout=500; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA secure_delete=ON; PRAGMA wal_autocheckpoint=0');
  } else {
    db = openWorldDatabase({ path: ':memory:', world });
  }
  const rawClose = db.close.bind(db);
  const rawPrepare = db.prepare;
  const rawExec = db.exec;
  if (!cachedSchemaMeta) {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'world_state'")
      .all().map(r => String(r.name));
    const resetSql = 'BEGIN IMMEDIATE;\n' + tables.map(t => `DELETE FROM "${t}";`).join('\n') +
      '\nUPDATE world_state SET commit_sequence=0 WHERE singleton=1;\nCOMMIT;';
    const schemaCount = Number(db.prepare('SELECT count(*) AS n FROM sqlite_schema').get()!.n);
    cachedSchemaMeta = { schemaCount, resetSql };
  }
  return {
    entry: { db, rawClose, rawPrepare, rawExec, schemaCount: cachedSchemaMeta.schemaCount, resetSql: cachedSchemaMeta.resetSql },
    preSeeded,
  };
}

function replayEntrySeed(entry: PooledDb, seed: SeedSnapshot): void {
  if (!entry.replaySeed) {
    const putRow = entry.rawPrepare.call(entry.db,
      'INSERT INTO current_rows (domain, id, version, value_json, commit_sequence) VALUES (?, ?, ?, ?, ?)');
    const putReceipt = entry.rawPrepare.call(entry.db,
      `INSERT INTO command_receipts (world_id, source_device_id, principal, subject_id, source_generation,
        command_id, request_digest, request_json, caller_json, receipt_json, commit_sequence)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const bumpState = entry.rawPrepare.call(entry.db,
      'UPDATE world_state SET commit_sequence=1 WHERE singleton=1');
    entry.replaySeed = () => {
      entry.rawExec.call(entry.db, 'BEGIN IMMEDIATE');
      try {
        for (const r of seed.rows) putRow.run(r.domain, r.id, r.version, r.value_json, r.commit_sequence);
        for (const c of seed.receipts) {
          putReceipt.run(c.world_id, c.source_device_id, c.principal, c.subject_id, c.source_generation,
            randomUUID(), c.request_digest, c.request_json, c.caller_json, c.receipt_json, c.commit_sequence);
        }
        bumpState.run();
        entry.rawExec.call(entry.db, 'COMMIT');
      } catch (err) {
        if (entry.db.isTransaction) entry.rawExec.call(entry.db, 'ROLLBACK');
        throw err;
      }
    };
  }
  entry.replaySeed();
}

function checkoutFixtureDb(): { db: ReturnType<typeof openWorldDatabase>; entry: PooledDb; preSeeded: boolean; release: () => void } {
  let entry: PooledDb | undefined;
  while (pooledFixtureDbs.length) {
    const candidate = pooledFixtureDbs.pop()!;
    if (candidate.db.isOpen) { entry = candidate; break; }
  }
  let preSeeded = false;
  if (!entry) {
    const created = createPooledDb();
    entry = created.entry;
    preSeeded = created.preSeeded;
  }
  const { db, rawClose, rawPrepare, rawExec, schemaCount, resetSql } = entry;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      if (db.prepare !== rawPrepare || db.exec !== rawExec || !db.isOpen) {
        if (db.isOpen) rawClose();
        return;
      }
      if (db.isTransaction) db.exec('ROLLBACK');
      const curSchema = Number(rawPrepare.call(db, 'SELECT count(*) AS n FROM sqlite_schema').get()!.n);
      const tempCount = Number(rawPrepare.call(db, 'SELECT count(*) AS n FROM sqlite_temp_schema').get()!.n);
      if (curSchema !== schemaCount || tempCount !== 0) { rawClose(); return; }
      rawExec.call(db, resetSql);
      pooledFixtureDbs.push(entry);
    } catch {
      try { if (db.isOpen) rawClose(); } catch {}
    }
  };
  Object.defineProperty(db, 'close', { configurable: true, writable: true, value: release });
  try { onTestFinished(release); } catch {}
  return { db, entry, preSeeded, release };
}

export function fixture(existingDb?: ReturnType<typeof openWorldDatabase>) {
  const pooled = existingDb === undefined ? checkoutFixtureDb() : undefined;
  const db = pooled ? pooled.db : existingDb!;
  const writer = worldTransactions(db, world);
  const budget = createBudgetPort();
  function write<T>(fn: (tx: WriteTransaction) => T): T {
    let value!: T;
    const commandId = randomUUID();
    const receipt = writer.commit({ method: 'execution.test', target: world, commandId, params: {}, protocolMajor: 1 }, owner, tx => {
      value = fn(tx);
      return { commandId, commitSequence: tx.commitSequence, result: {}, status: 'applied' };
    });
    if ('error' in receipt) throw receipt.error;
    return value;
  }
  const send = interventionMailHandler(mailHandlers(world)('conversation.send'));
  const assignments = assignmentHandlers({ settingsFor: service, sessions: { revoke: service }, artifacts: { registered: service } });
  function post(scope: ExecutionScope | undefined, messageId: string, workspace?: WorkspaceRef, target = ceo) {
    return execute(writer, { commandId: messageId, protocolMajor: 1, method: 'conversation.send', target: world,
      params: { ...scope, conversationId: 'desk/' + target.roleId, recipients: [target], messageId, body: messageId, ...(workspace && { workspace }) } }, owner, send);
  }
  function offer(scope: ExecutionScope | undefined, messageId: string, workspace: WorkspaceRef, offeredTo = editor, origin = ceo) {
    return execute(writer, { commandId: messageId, protocolMajor: 1, method: 'assignments.dispatch', target: origin,
      params: { ...scope, conversationId: 'offers', offeredTo, messageId, body: messageId, workspace } }, owner, assignments['assignments.dispatch']);
  }
  function configure(tx: WriteTransaction, role: RoleAddress, scope: ExecutionScope, prompt: string, version: number, edges: OrganizationRelation[] = []) {
    put(tx, { domain: 'organization.role', id: role.roleId }, { address: role, ...scope,
      organization: { archived: false, settingsVersion: version, settings: { ...roleSettings, prompt },
        values: { executionScope: scope, displayName: role.roleId, relations: edges } } });
  }
  if (pooled?.preSeeded) {
    // Freshly deserialized from seededFixtureBytes — already contains the seed rows & receipts.
  } else if (pooled && seedSnapshot) {
    replayEntrySeed(pooled.entry, seedSnapshot);
  } else {
    write(tx => {
      put(tx, { domain: 'organization.world', id: world.worldId }, {
        office,
        organization: { archived: false, values: { executionScope: global, office, relations: [] } },
      });
      const roots = { preferredRoot: studio, roots: [{ kind: 'folder', workspace: studio }, { kind: 'repository', workspace: repo }] };
      put(tx, { domain: 'organization.node', id: 'a' }, {
        workspace: studio, roots,
        organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
          settingsVersion: 1, settings: { rules: '制作规则' }, values: { executionScope: business('a'), roots } },
      });
      const shopRoots = { preferredRoot: shop, roots: [{ kind: 'folder', workspace: shop }] };
      put(tx, { domain: 'organization.node', id: 'b' }, {
        workspace: shop, roots: shopRoots,
        organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
          values: { executionScope: business('b'), roots: shopRoots } },
      });
      configure(tx, ceo, global, '总办', 1);
      configure(tx, editor, business('a'), '编辑', 1);
      put(tx, skillVersionRef(roleSettings.skills[0]!), { ...roleSettings.skills[0], name: '笔记', purpose: '记录结果',
        installedPath: '/installed/notes/v1', digest: 'a'.repeat(64), source: studio, roleIds: [] });
      for (const scopeId of ['a', 'b']) put(tx, grantRef({ scope: 'node', worldId: world.worldId, scopeId, execution: host, credentialRef: 'ref' }),
        { scope: 'node', worldId: world.worldId, scopeId, execution: host, credentialRef: 'ref', granted: true, decisionId: 'grant/' + scopeId });
    });
    if (pooled && !seedSnapshot) {
      seedSnapshot = {
        rows: db.prepare('SELECT domain, id, version, value_json, commit_sequence FROM current_rows ORDER BY commit_sequence, domain, id')
          .all() as SeedSnapshot['rows'],
        receipts: db.prepare(
          'SELECT world_id, source_device_id, principal, subject_id, source_generation, request_digest, request_json, caller_json, receipt_json, commit_sequence FROM command_receipts',
        ).all() as SeedSnapshot['receipts'],
      };
      seededFixtureBytes ??= (db as unknown as SerializableDatabase).serialize();
    }
  }
  function open(role: RoleAddress, scope: ExecutionScope, workspace: WorkspaceRef, hotReload = true, openAccount = account) {
    return write(tx => {
      const selection = nextMailSelection(db, tx, role);
      expect(selection).toEqual({ scope, workspace });
      const input = settingsFor(tx, role, selection!);
      const session = prepareRoleSession(db, tx, role, input, openAccount, { hotReload })!;
      const round: RoundRef = { role, sessionId: session.sessionId, occupancyGeneration: session.occupancyGeneration,
        attemptId: randomUUID(), roundId: randomUUID() };
      const tree = { launchId: round.sessionId, treeId: round.sessionId, treeGeneration: 1 };
      const intent = prepareMailWake(db, tx, budget, { round, tree, workspace, roleInput: input,
        credentialRefs: ['ref'], estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20,
          windows: [{ windowId: 'w', reservedBps: 1 }], basis: { kind: 'estimated', sourceRef: 'estimate', observedAtMs: 1 } } })!;
      const header = { sender: host, receiver: host, protocolMajor: 1, requestId: round.attemptId, engineLaunchId: 'engine', connectionGeneration: 1 };
      const frame = takeOpen(tx, round.attemptId, { local: host, peer: host, ...header }, { header, kind: 'tree.challenge', challenge: 'nonce', tree }, 'build')!;
      consumeOpenPermit(tx, budget, frame.permit);
      return { input, intent, frame, round, session };
    });
  }
  function accept(frame: NonNullable<ReturnType<typeof takeOpen>> | OpenRoundV2, opened = true) {
    const { header, tree, workspace, permit: { binding } } = frame;
    const { round } = binding;
    const link = { local: host, peer: host, ...header };
    const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
    write(tx => {
      confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree, header, challenge: 'nonce',
        bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
        agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
        proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
      if (opened) ingestInterventionReport(db, tx, budget, link, tree, { kind: 'driver.roundOpenedV2',
        header: { ...header, requestId: 'open/' + round.attemptId }, target, openRequestId: header.requestId,
        sourceRef: 'open/' + round.attemptId, workspaceIdentity: { workspace, volumeId: 'volume', fileId: workspace.relativePath },
        session: { tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
        runtime: { execution: host, driverId: 'claude', platform: process.platform, authMode: 'subscription',
          accountRef: binding.accountRef, accountConfigVersion: binding.accountConfigVersion,
          actualDriverVersion: binding.driverVersion, configurationDigest: 'cfg' },
        actualModel: binding.model });
      const messageIds = frame.inputs.flatMap(i => 'messageId' in i ? [i.messageId] : []);
      if (messageIds.length) ingestInterventionReport(db, tx, budget, link, tree, { kind: 'driver.consumed',
        header: { ...header, requestId: 'echo/' + round.attemptId }, target,
        messageIds: messageIds as [string, ...string[]],
        vendorRequestId: 'input/' + round.attemptId, evidenceRef: 'echo/' + round.attemptId });
    });
  }
  function finish(frame: NonNullable<ReturnType<typeof takeOpen>> | OpenRoundV2) {
    write(tx => {
      const { round } = frame.permit.binding;
      tx.apply(settleRound(tx, budget, frame.permit.consumptionId, { header: frame.header, kind: 'driver.terminal',
        target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 }, state: 'completed', sourceRef: 'finish/' + round.attemptId }));
      refreshWake(db, tx, round.role);
    });
  }
  return { db, writer, budget, write, open, accept, finish, post, offer, configure, assignments };
}
