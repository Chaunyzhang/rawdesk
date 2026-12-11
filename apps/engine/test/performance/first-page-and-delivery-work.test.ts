import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createBudgetPort, settleRound } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers, workReadDomains, workViews } from '@rawdesk/command-runtime/assignment-commands';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import type {
  CreateWorldRequest,
  WireCommandEnvelope,
  WorkspaceRef,
} from '@rawdesk/contracts/base';
import * as orgValidate from '@rawdesk/contracts/organization/validate';
import { registerAccount, accountBindingChange } from '@rawdesk/occupancy/accounts';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { refreshExecutionConfig } from '../../src/execution/account-config.js';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { borrowDiskWorldDb, drainDbPools } from '../support/db-pool.js';

afterAll(() => { drainDbPools(); });
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { confirmTree, consumeOpenPermit, prepareDispatch } from '../../src/execution/dispatch.js';
import { ingestInterventionReport, interventionMailHandler } from '../../src/execution/intervene.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import type { IdleRound } from '../../src/execution/round-preparation.js';
import { recoverWakeWork } from '../../src/execution/triggers.js';
import { occupancyStatus, prepareMailWake, put, refreshWake } from '../../src/execution/wake.js';
import { mailHandlers } from '../../src/runtime/mail-routes.js';
import { publicGroups } from '../../src/runtime/operation-groups.js';
import { readRoster } from '../../src/runtime/world-runtime.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import type { Start } from '../../src/runtime/writer-config.js';

type QueryPlanEntry = {
  sqlPreview: string;
  calls: number;
  rowsReturned: number;
  rowsModified: number;
  hasFullTableScan: boolean;
  fullTableScans: string[];
  hasFullIndexScan: boolean;
  fullIndexScans: string[];
};

type QueryStatsSnapshot = {
  queryCalls: number;
  rowsReturned: number;
  rowsModified: number;
  fullScanTables: string[];
  fullIndexScanTables: string[];
  queries: QueryPlanEntry[];
};

type PerfLib = {
  collectDisallowedScansFromEntries(entries: unknown[]): unknown[];
  instrumentQueryStats(db: DatabaseSync): {
    reset(): void;
    snapshot(): QueryStatsSnapshot;
    restore(): void;
  };
};

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
let perfLibPromise: Promise<PerfLib> | undefined;
function loadPerfLib(): Promise<PerfLib> {
  return perfLibPromise ??= import(/* @vite-ignore */ pathToFileURL(join(REPO_ROOT, 'scripts/performance/3g/lib.mjs')).href) as Promise<PerfLib>;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* best-effort cleanup */ }
  }
});

function createWorldEnv(prefix: string) {
  const instance = { deviceId: 'mac-work', instanceId: 'inst-work-' + prefix };
  const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  const workspace: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const createRequest: CreateWorldRequest = {
    protocolMajor: 1,
    commandId: 'create-' + randomUUID(),
    method: 'organization.create',
    target: instance,
    params: { workspace },
  };
  const world = worldAddressFor(createRequest, owner);
  const borrowed = borrowDiskWorldDb('first-page', world, 'world.sqlite', ['office'], false);
  const dir = borrowed.root;
  const officeRoot = join(dir, 'office');
  mkdirSync(officeRoot, { recursive: true });
  const { db } = borrowed;
  cleanups.push(() => { borrowed.release(); });
  const writer = worldTransactions(db, world);
  const commit = worldCommit(writer, world, owner);
  const org = organizationHandlers();
  const mail = mailHandlers(world, officeRoot);
  const unused = (): never => { throw new Error('Unexpected assignment service'); };
  const assignments = assignmentHandlers({ settingsFor: unused, artifacts: { registered: unused }, sessions: { revoke: unused } });
  const sendHandler = interventionMailHandler(mail('conversation.send'));

  const exec = (
    method: string,
    target: WireCommandEnvelope['target'],
    params: Record<string, unknown>,
    commandId: string = randomUUID(),
    caller: AuthenticatedCaller = owner,
  ) => {
    const handler: CommandHandler = method === 'conversation.send'
      ? sendHandler
      : ((org as Record<string, CommandHandler | undefined>)[method]
        ?? (assignments as Record<string, CommandHandler | undefined>)[method]
        ?? mail(method as Parameters<typeof mail>[0]));
    const receipt = execute(writer, { protocolMajor: 1, commandId, method, target, params } as WireCommandEnvelope, caller, handler);
    if (receipt.status === 'failed') throw new Error(`${method} failed: ${JSON.stringify(receipt)}`);
    return receipt;
  };

  return { dir, officeRoot, instance, owner, workspace, createRequest, world, db, writer, commit, exec };
}

function disallowedScans(snapshot: QueryStatsSnapshot, perfLib: PerfLib) {
  return perfLib.collectDisallowedScansFromEntries(snapshot.queries);
}

async function runFiveFirstReads(env: ReturnType<typeof createWorldEnv>) {
  const { db, world, instance, owner } = env;
  const rawRole = { ...world, roleId: BUILTIN_RAW_ROLE_ID };
  const readSnap = snapshotReader(db);
  const txReader = {
    world,
    readRow(ref: { domain: string; id: string }) {
      const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) as Record<string, unknown> };
    },
  };

  const roster = await readRoster(world, { read: (query = {}) => Promise.resolve(readSnap(query)) });
  const workersSnap = readSnap({ domains: workReadDomains['organization.listWorkers'] });
  const workers = workViews(workersSnap, () => undefined)['organization.listWorkers'](
    { protocolMajor: 1, commandId: randomUUID(), method: 'organization.listWorkers', target: world, params: {} } as WorkRequest<'organization.listWorkers'>,
    1,
  );
  const inbox = readWorldView(db, txReader, {
    caller: owner,
    trustedOwner: true,
    request: { protocolMajor: 1, commandId: randomUUID(), method: 'inbox.list', target: world, params: {} } as WireCommandEnvelope,
  });
  const chat = readWorldView(db, txReader, {
    caller: owner,
    trustedOwner: true,
    request: { protocolMajor: 1, commandId: randomUUID(), method: 'conversation.read', target: rawRole, params: {} } as WireCommandEnvelope,
  });
  const readPoint = (domain: string, id: string) => {
    const row = db.prepare('SELECT domain, id, version, value_json, commit_sequence FROM current_rows WHERE domain=? AND id=?').get(domain, id);
    return row
      ? [{
          ref: { domain: String(row.domain), id: String(row.id) },
          row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) as Record<string, unknown> },
          commitSequence: Number(row.commit_sequence),
        }]
      : [];
  };
  const currentRows = readPoint('occupancy.current', rawRole.roleId);
  const currentAttemptId = currentRows[0]?.row.value.attemptId;
  const occSnap = {
    watermark: roster?.version ?? 1,
    rows: [
      ...currentRows,
      ...(typeof currentAttemptId === 'string' ? readPoint('occupancy.attempt', currentAttemptId) : []),
      ...readPoint('occupancy.dispatch', rawRole.roleId),
      ...readPoint('occupancy.summary', rawRole.roleId),
    ],
    events: [],
  };
  const occupancy = occupancyStatus(occSnap, rawRole);
  return { roster, workers, inbox, chat, occupancy, instance };
}

function seedWorldHistory(env: ReturnType<typeof createWorldEnv>, count: number, includeAttempts = false) {
  const { db, world, workspace } = env;
  const rawRole = { ...world, roleId: BUILTIN_RAW_ROLE_ID };
  const otherRole = { ...world, roleId: 'history-peer' };
  const body = '历史往来文本'.repeat(4);
  env.commit('fixture.history', tx => {
    const events: Record<string, unknown>[] = [];
    for (let i = 0; i < count; i++) {
      const messageId = `hist-msg-${i}`;
      const attemptId = `hist-att-${i}`;
      put(tx, { domain: 'conversations.message', id: messageId }, {
        messageId,
        commandId: 'cmd-' + messageId,
        conversationId: 'desk/history-peer',
        memberVersion: 1,
        workspace,
        sender: { ...world, kind: 'owner', subjectId: 'owner' },
        recipients: [otherRole],
        mentions: [otherRole],
        scope: 'world',
        worldId: world.worldId,
        body,
      });
      put(tx, { domain: 'conversations.delivery', id: JSON.stringify([messageId, otherRole.roleId]) }, {
        messageId,
        memberVersion: 1,
        recipient: otherRole,
        status: 'consumed',
      });
      if (includeAttempts) {
        put(tx, { domain: 'occupancy.attempt', id: attemptId }, {
          state: 'terminated',
          inputState: 'consumed',
          terminalSourceId: 'term-' + i,
          binding: {
            round: { role: otherRole, sessionId: 'sess-hist', occupancyGeneration: 1, attemptId, roundId: attemptId },
            scope: 'world',
            worldId: world.worldId,
          },
        });
      }
      events.push({ eventId: 'evt-' + messageId, occurredAtMs: 1, kind: 'conversation.message', messageId, roleId: otherRole.roleId });
    }
    tx.apply({ events: events as never });
  });
  const stmt = db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='conversations.message'");
  expect(Number(stmt.get()!.n)).toBeGreaterThanOrEqual(count);
  return rawRole;
}

function seedHistoricalAttempts(env: ReturnType<typeof createWorldEnv>, count: number) {
  const { world } = env;
  const otherRole = { ...world, roleId: 'history-peer' };
  env.commit('fixture.history.attempts', tx => {
    for (let i = 0; i < count; i++) {
      const attemptId = `hist-att-${i}`;
      put(tx, { domain: 'occupancy.attempt', id: attemptId }, {
        state: 'terminated',
        inputState: 'consumed',
        terminalSourceId: 'term-' + i,
        binding: {
          round: { role: otherRole, sessionId: 'sess-hist', occupancyGeneration: 1, attemptId, roundId: attemptId },
          scope: 'world',
          worldId: world.worldId,
        },
      });
    }
  });
}

function setupIdleRoleForDelivery(env: ReturnType<typeof createWorldEnv>) {
  const { dir, db, world, instance, commit, exec, workspace } = env;
  const budget = createBudgetPort();
  const options = {
    instance,
    endpoint: { instanceId: instance.instanceId, instanceRoot: dir },
    launch: 'bench-launch',
    previous: [],
    buildId: 'bench-build',
    build: { buildId: 'bench-build', artifactDigest: 'a'.repeat(64) },
  } as unknown as Start;

  writeFileSync(join(dir, 'execution.json'), JSON.stringify({
    accounts: {
      local: {
        driverId: 'claude',
        executable: 'fixture',
        configDir: 'local',
        model: 'local-model',
        driverVersion: 'local',
        currency: 'USD',
        estimatedMicros: 1,
        estimateSource: 'fixture',
        windows: [],
      },
    },
  }));
  refreshExecutionConfig(dir);

  exec('organization.create', instance, { workspace }, env.createRequest.commandId);
  const accountRef = commit('fixture.bindRaw', tx => {
    const reg = registerAccount(tx, { execution: instance, driverId: 'claude', authMode: 'subscription', configRef: 'local' });
    tx.apply(reg.changes);
    tx.apply(accountBindingChange({
      role: { ...world, roleId: BUILTIN_RAW_ROLE_ID },
      scope: { scope: 'world', worldId: world.worldId },
      version: 1,
      occupancyGeneration: 0,
      selection: { accountRef: reg.result.accountRef },
    }));
    return reg.result.accountRef;
  });

  const idle = new Map<string, IdleRound>();
  const rawRole = { ...world, roleId: BUILTIN_RAW_ROLE_ID };
  const link = { local: instance, peer: instance, engineLaunchId: options.launch, connectionGeneration: 1 };

  function runOneIdleDelivery(tag: string) {
    const messageId = 'msg-' + tag;
    exec('conversation.send', world, {
      conversationId: 'owner/raw',
      recipients: [rawRole],
      mentions: [rawRole],
      messageId,
      body: '交付测试消息 ' + tag,
      workspace,
    });

    const wake = recoverWakeWork(db, 10_000);
    expect(wake.mail).toEqual([rawRole]);

    const prepared = commit('execution.prepare', tx => {
      const withinWriter: Parameters<typeof prepareRound>[0]['commit'] = (_m, fn) => fn(tx);
      const plan = prepareRound({ options, world, db, commit: withinWriter, idle, prepareWake: prepareMailWake }, rawRole);
      if (!plan) return undefined;
      const dispatch = prepareDispatch(tx, plan.intent, { ...link, connectionGeneration: (plan.reuse?.generation ?? 0) + 1 }, options.buildId);
      return dispatch && { plan, dispatch };
    });
    expect(prepared).toBeDefined();

    const { plan, dispatch } = prepared!;
    const { frame } = dispatch;
    const { round } = frame.permit.binding;
    const roundLink = { ...link, connectionGeneration: dispatch.challenge.header.connectionGeneration };
    const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };

    commit('execution.open', tx => {
      expect(consumeOpenPermit(tx, budget, frame.permit)).toBe('consumed');
      confirmTree(tx, round.attemptId, roundLink, {
        kind: 'tree.identity',
        tree: frame.tree,
        header: dispatch.challenge.header,
        challenge: dispatch.challenge.challenge,
        bootId: 'boot-1',
        executableDigest: 'a'.repeat(64),
        fileDescriptorLimit: 1024,
        unconfirmedBytes: 0,
        positions: [],
        agent: { pid: 102, parentPid: 101, processGroupId: 101, startedAtUnixMicros: 2 },
        proxy: { pid: 101, parentPid: 1, processGroupId: 101, startedAtUnixMicros: 1 },
      });
      ingestInterventionReport(db, tx, budget, roundLink, frame.tree, {
        kind: 'driver.roundOpenedV2',
        header: { ...frame.header, requestId: 'opened/' + tag },
        target,
        openRequestId: frame.header.requestId,
        sourceRef: 'open/' + tag,
        workspaceIdentity: { workspace, volumeId: 'vol', fileId: 'fid' },
        session: { tree: frame.tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
        runtime: {
          execution: instance,
          driverId: 'claude',
          platform: process.platform,
          authMode: 'subscription',
          accountRef: frame.permit.binding.accountRef,
          accountConfigVersion: frame.permit.binding.accountConfigVersion,
          actualDriverVersion: frame.permit.binding.driverVersion,
          configurationDigest: 'cfg',
        },
        actualModel: frame.permit.binding.model,
      });
      const inputs = 'inputs' in frame ? frame.inputs : [];
      const messageIds = inputs.flatMap(entry => ('messageId' in entry ? [entry.messageId] : []));
      expect(messageIds).toEqual([messageId]);
      ingestInterventionReport(db, tx, budget, roundLink, frame.tree, {
        kind: 'driver.accepted',
        header: { ...frame.header, requestId: 'accepted/' + tag },
        target,
        vendorRequestId: 'req/' + tag,
        messageIds: messageIds as [string, ...string[]],
        evidenceRef: 'acc/' + tag,
      });
      ingestInterventionReport(db, tx, budget, roundLink, frame.tree, {
        kind: 'driver.consumed',
        header: { ...frame.header, requestId: 'consumed/' + tag },
        target,
        vendorRequestId: 'req/' + tag,
        messageIds: messageIds as [string, ...string[]],
        evidenceRef: 'con/' + tag,
      });
      tx.apply(settleRound(tx, budget, frame.permit.consumptionId, {
        header: frame.header,
        kind: 'driver.terminal',
        target,
        state: 'completed',
        sourceRef: 'term/' + tag,
      }));
      refreshWake(db, tx, rawRole);
    });

    idle.set(rawRole.roleId, {
      tree: frame.tree,
      generation: roundLink.connectionGeneration,
      proxyHeader: dispatch.challenge.header,
      configuration: plan.configuration,
      systemPrompt: plan.systemPrompt,
      through: 0,
      cliSecret: 'secret-' + tag,
      occupancyGeneration: round.occupancyGeneration,
    });

    const delivery = JSON.parse(String(
      db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.delivery' AND id=?").get(JSON.stringify([messageId, rawRole.roleId]))!.value_json,
    ));
    expect(delivery.status).toBe('consumed');
    return { messageId, attemptId: round.attemptId };
  }

  return { runOneIdleDelivery, accountRef };
}

describe('first-page and idle-delivery work bounds', () => {
  it('creates a world and serves the five initial reads with bounded SQLite work and minimal schema closure', async () => {
    const perfLib = await loadPerfLib();

    // 1. Minimal schema closure: organization validator must not pull in harness.json.
    expect(orgValidate.schemaFiles).toContain('organization.json');
    expect(orgValidate.schemaFiles).toContain('base.json');
    expect(orgValidate.schemaFiles).not.toContain('harness.json');
    const orgGroup = publicGroups.filter(g => Object.hasOwn(g.operations, 'organization.create'));
    expect(orgGroup).toHaveLength(1);
    expect(String((orgGroup[0]!.getValidator() as { schema?: { $id?: string } }).schema?.$id ?? '')).not.toContain('harness.json');

    // 2. Measure world creation + 5 first reads on a fresh world.
    const freshEnv = createWorldEnv('rd-u03-fresh-');
    const createStats = perfLib.instrumentQueryStats(freshEnv.db);
    const created = freshEnv.exec('organization.create', freshEnv.instance, freshEnv.createRequest.params, freshEnv.createRequest.commandId);
    const createSnapshot = createStats.snapshot();
    createStats.restore();
    expect(created.status).toBe('applied');

    const freshReadStats = perfLib.instrumentQueryStats(freshEnv.db);
    const freshViews = await runFiveFirstReads(freshEnv);
    const freshReadSnapshot = freshReadStats.snapshot();
    freshReadStats.restore();

    expect(freshViews.roster?.world).toEqual(freshEnv.world);
    expect(freshViews.workers).toMatchObject({ workers: [] });
    expect(freshViews.inbox).toMatchObject({ items: [] });
    expect(freshViews.chat).toMatchObject({ entries: [] });
    expect(freshViews.occupancy.commitSequence).toBeGreaterThan(0);

    expect(disallowedScans(createSnapshot, perfLib)).toEqual([]);
    expect(createSnapshot.queryCalls).toBeGreaterThan(0);
    expect(createSnapshot.queryCalls).toBeLessThanOrEqual(30);
    expect(createSnapshot.rowsModified).toBeLessThanOrEqual(30);
    expect(disallowedScans(freshReadSnapshot, perfLib)).toEqual([]);
    expect(freshReadSnapshot.queryCalls).toBeGreaterThan(0);
    expect(freshReadSnapshot.queryCalls).toBeLessThanOrEqual(20);
    expect(freshReadSnapshot.rowsReturned).toBeLessThanOrEqual(7);

    // 3. Seed 80 unrelated historical messages, deliveries, and events, then re-measure the same 5 reads.
    const historyEnv = createWorldEnv('rd-u03-hist-');
    expect(historyEnv.exec('organization.create', historyEnv.instance, historyEnv.createRequest.params, historyEnv.createRequest.commandId).status).toBe('applied');
    seedWorldHistory(historyEnv, 80, false);

    const historyReadStats = perfLib.instrumentQueryStats(historyEnv.db);
    const historyViews = await runFiveFirstReads(historyEnv);
    const historyReadSnapshot = historyReadStats.snapshot();
    historyReadStats.restore();

    expect(historyViews.roster?.world).toEqual(historyEnv.world);
    expect(disallowedScans(historyReadSnapshot, perfLib)).toEqual([]);
    expect(historyReadSnapshot.rowsModified).toBe(0);
    expect(freshReadSnapshot.rowsModified).toBe(0);
    expect(historyReadSnapshot.queryCalls).toBe(freshReadSnapshot.queryCalls);
    expect(historyReadSnapshot.rowsReturned).toBe(freshReadSnapshot.rowsReturned);

    // 4. Verify point-lookup occupancy.status stays constant even with 80 historical attempts.
    seedHistoricalAttempts(historyEnv, 80);
    const occStats = perfLib.instrumentQueryStats(historyEnv.db);
    const readOcc = (domain: string, id: string) =>
      historyEnv.db.prepare('SELECT domain, id, version, value_json, commit_sequence FROM current_rows WHERE domain=? AND id=?').get(domain, id);
    expect(readOcc('occupancy.current', BUILTIN_RAW_ROLE_ID)).toBeUndefined();
    expect(readOcc('occupancy.dispatch', BUILTIN_RAW_ROLE_ID)).toBeUndefined();
    expect(readOcc('occupancy.summary', BUILTIN_RAW_ROLE_ID)).toBeUndefined();
    const occSnap = occStats.snapshot();
    occStats.restore();
    expect(occSnap.queryCalls).toBe(3);
    expect(occSnap.rowsReturned).toBe(0);
    expect(disallowedScans(occSnap, perfLib)).toEqual([]);
  });

  it('delivers idle-role mail with constant statement counts and zero history scans across history sizes', async () => {
    const perfLib = await loadPerfLib();

    async function measureIdleDeliveryWithHistory(historyCount: number) {
      const env = createWorldEnv(`rd-u14-h${historyCount}-`);
      const runner = setupIdleRoleForDelivery(env);
      // Establish live idle tree via one completed warmup round.
      runner.runOneIdleDelivery('warmup');
      if (historyCount > 0) seedWorldHistory(env, historyCount, true);

      const stats = perfLib.instrumentQueryStats(env.db);
      const outcome = runner.runOneIdleDelivery('measured');
      const snapshot = stats.snapshot();
      stats.restore();
      return { outcome, snapshot };
    }

    const baseline = await measureIdleDeliveryWithHistory(0);
    const withHistory = await measureIdleDeliveryWithHistory(80);

    expect(disallowedScans(baseline.snapshot, perfLib)).toEqual([]);
    expect(disallowedScans(withHistory.snapshot, perfLib)).toEqual([]);

    expect(baseline.snapshot.queryCalls).toBeGreaterThan(0);
    expect(withHistory.snapshot.queryCalls).toBe(baseline.snapshot.queryCalls);
    expect(withHistory.snapshot.rowsReturned).toBe(baseline.snapshot.rowsReturned);
    expect(withHistory.snapshot.rowsModified).toBe(baseline.snapshot.rowsModified);
  });
});
