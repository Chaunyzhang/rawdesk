// Boss 2026-12-09: a round whose result went unrecorded goes to the role's own Agent, not to the boss.
// Its letters come back in the role's next round after a note; the boss gets no card unless stopping the process fails.
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BroadcastChannel } from 'node:worker_threads';
import { expect, it, onTestFinished, vi } from 'vitest';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import type { SystemMessagePage } from '@rawdesk/contracts/owner';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { accountProfileSnapshotRef } from '../../src/execution/account-recovery.js';
import { confirmTree, consumeOpenPermit, markUnconfirmed, prepareDispatch } from '../../src/execution/dispatch.js';
import { handOverAttempt, handOverOrphanedRounds, handOverRound, lostRoundRef, processStopFailedItemId } from '../../src/execution/hand-over.js';
import { placementCommands, placementWorker } from '../../src/execution/handoff-worker.js';
import { ingestInterventionReport, recordMailSend, takeHarnessMail } from '../../src/execution/intervene.js';
import { wake } from '../../src/execution/open-round.js';
import { reconcileAction } from '../../src/execution/provider-requests.js';
import { roundWriterActions } from '../../src/execution/reconnect-actions.js';
import { roundControls } from '../../src/execution/round-control.js';
import { roundLinkMessages, roundPermitMessages, roundReportMessages } from '../../src/execution/round-messages.js';
import type { IdleRound } from '../../src/execution/round-preparation.js';
import { mailSchedule } from '../../src/execution/schedule.js';
import { prepareAdoption } from '../../src/execution/vendor-turn.js';
import { deliveryRef, prepareMailWake, put } from '../../src/execution/wake.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { borrowMemoryWorldDb } from '../support/db-pool.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { account, business, ceo, editor, fixture, host, owner, repo, world } from '../support/world.js';
import { header, link, running, scope } from '../support/role-commands.js';

function setup(f = fixture()) {
  onTestFinished(() => f.db.close());
  const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id })?.value);
  const systemMessages = () => f.write(tx => readWorldView(f.db, tx, {
    request: { protocolMajor: 1, commandId: 'sys', target: world, method: 'system.messages', params: {} },
    caller: owner, trustedOwner: true,
  }) as SystemMessagePage).messages;
  const wakeStatus = () => row(mailWakeupRef(editor).domain, mailWakeupRef(editor).id)?.status;
  return { ...f, row, systemMessages, wake: wakeStatus };
}

it('gives a round whose result went unrecorded to the role\'s next round with a note, and shows the boss nothing', () => {
  const f = setup();
  f.post(scope, 'first-letter', repo, editor);
  const lost = f.open(editor, scope, repo);
  const id = lost.round.attemptId;
  f.write(tx => markUnconfirmed(tx, { attemptId: id, reason: 'Driver connection closed' }));
  expect(f.row('occupancy.attempt', id)).toMatchObject({ state: 'needsReconciliation' });
  expect(f.systemMessages()).toEqual([]);

  expect(f.write(tx => handOverRound(f.db, tx, id))).toBe('handedOver');
  const delivery = deliveryRef('first-letter', editor.roleId).id;
  expect(f.row('occupancy.attempt', id)).toMatchObject({ state: 'terminated' });
  expect(f.row('execution.mailInput', delivery)?.attemptId).toBeNull();
  expect(['queued', 'nextRound']).toContain(f.row('conversations.roundDelivery', delivery)?.state);
  expect(f.row('conversations.roundDelivery', delivery)).not.toHaveProperty('round');
  expect(f.row('execution.handOver', delivery)).toMatchObject({ fromAttemptId: id, count: 1 });
  expect(f.row('execution.handOver', delivery)).not.toHaveProperty('reason');
  expect(f.row(lostRoundRef(id).domain, lostRoundRef(id).id)).toMatchObject({ reason: 'Driver connection closed' });
  expect(f.wake()).toBe('pending');
  // What the lost round did outside stays unknown; checking it is the Agent's.
  expect(execute(f.writer, { protocolMajor: 1, target: editor, method: 'actions.reconcile', commandId: 'check',
    params: { round: lost.round, disposition: 'check', originalRequestId: id } }, owner, reconcileAction(f.db)))
    .toMatchObject({ result: { state: 'unknown', sourceRef: JSON.stringify(['execution.lostRound', id]) } });

  // The next round opens with the note, then the letter itself.
  const next = f.open(editor, scope, repo);
  expect(next.intent.messageIds).toEqual(['first-letter']);
  expect(next.frame.inputs).toHaveLength(2);
  expect(next.frame.inputs[0]).toMatchObject({ kind: 'occurrence', scope,
    prompt: expect.stringMatching(/^RawDesk 提示：下面这条消息之前已经交给过这个岗位.*\n- first-letter\n.*做过的不要重做，没做完的接着做。$/s) });
  expect(next.frame.inputs[1]).toMatchObject({ messageId: 'first-letter' });

  // Lost again, the letter goes back but no longer wakes the role by itself.
  f.write(tx => markUnconfirmed(tx, { attemptId: next.round.attemptId, reason: 'Driver connection closed' }));
  f.write(tx => handOverRound(f.db, tx, next.round.attemptId));
  expect(f.row('execution.handOver', delivery)).toMatchObject({ fromAttemptId: next.round.attemptId, count: 2 });
  expect(f.wake()).not.toBe('pending');
  // The role's next wake carries it again, with the note for it alone.
  f.post(scope, 'second-letter', repo, editor);
  const third = f.open(editor, scope, repo);
  expect(third.intent.messageIds).toEqual(['first-letter', 'second-letter']);
  const note = third.frame.inputs[0] as { kind: string; prompt: string };
  expect(note.kind).toBe('occurrence');
  expect(note.prompt).toContain('- first-letter');
  expect(note.prompt).not.toContain('second-letter');
  expect(f.systemMessages()).toEqual([]);
});

it('carries the note again when the round that carried it never went out', () => {
  const f = setup();
  f.post(scope, 'letter', repo, editor);
  const lost = f.open(editor, scope, repo);
  f.write(tx => markUnconfirmed(tx, { attemptId: lost.round.attemptId, reason: 'Driver connection closed' }));
  f.write(tx => handOverRound(f.db, tx, lost.round.attemptId));
  const unsent = f.open(editor, scope, repo);
  expect(unsent.frame.inputs[0]).toMatchObject({ kind: 'occurrence' });
  // This round never used its permit, so it never reached the Agent: the letter and its note come back together.
  const use = { domain: 'budget.permitUse', id: unsent.frame.permit.permitId };
  f.write(tx => tx.apply({ deletes: [{ ref: use, expectedVersion: tx.readRow(use)!.version }] }));
  f.write(tx => markUnconfirmed(tx, { attemptId: unsent.round.attemptId, reason: 'socket refused' }));
  expect(f.row('occupancy.attempt', unsent.round.attemptId)).toMatchObject({ state: 'released' });
  const again = f.open(editor, scope, repo);
  expect(again.intent.messageIds).toEqual(['letter']);
  expect(again.frame.inputs[0]).toMatchObject({ kind: 'occurrence', prompt: expect.stringContaining('- letter') });
});

it('hands a round left starting by a reset to the incoming session', async () => {
  const f = setup(fixture(borrowMemoryWorldDb(world, false).db));
  const writer = worldTransactions(f.db, world, checkPlacementWrite);
  let accountRef = '';
  writer.commit({ protocolMajor: 1, commandId: 'register', method: 'test.register', target: world, params: {} }, owner, tx => {
    const registered = registerAccount(tx, { execution: host, driverId: 'claude', configRef: 'c', authMode: 'subscription' });
    tx.apply(registered.changes);
    accountRef = registered.result.accountRef;
    return { commandId: 'register', commitSequence: tx.commitSequence, result: {}, status: 'applied' };
  });
  const handlers = placementCommands(f.db, {
    resolveTarget: () => ({ ...account, accountRef, driverId: 'claude', workspace: repo,
      carry: { configurationDigest: 'c', contextTokens: 16000, outputReserveTokens: 256, estimateMarginTokens: 256, toolDescriptions: 'memory.graph' } }),
    canReadArtifact: () => true, closeWorker: async () => {},
  } as never);
  expect(execute(writer, { protocolMajor: 1, commandId: 'start', target: editor, method: 'occupancy.start',
    params: { occupancyGeneration: 0, selection: { accountRef, model: account.model } } }, owner, handlers['occupancy.start']!).status).toBe('applied');
  // The boss's letter went to the CLI, and the boss reset the session before the round reported back.
  f.post(scope, 'what-does-it-say', repo, editor);
  const starting = f.open(editor, scope, repo, false, { ...account, accountRef });
  expect(f.row('occupancy.attempt', starting.round.attemptId)).toMatchObject({ state: 'starting', inputState: 'possiblySent' });
  const reset = execute(writer, { protocolMajor: 1, commandId: 'reset', target: editor, method: 'occupancy.reset',
    params: { occupancyGeneration: starting.round.occupancyGeneration } }, owner, handlers['occupancy.reset']!);
  if ('error' in reset) throw reset.error;
  await placementWorker(f.db, worldCommit(writer, world, owner), async () => {}).resume((reset.result as { handoffId: string }).handoffId);
  // Hand-over settles the used budget reservation immediately (without waiting for later disconnect notifications).
  expect(f.row('budget.reservation', starting.frame.permit.intentId)).toMatchObject({ state: 'settled' });
  // The engine closing the round's connection afterwards finds it already handed over: still no card.
  f.write(tx => markUnconfirmed(tx, { attemptId: starting.round.attemptId, reason: 'Driver connection closed' }));
  expect(f.row('budget.reservation', starting.frame.permit.intentId)).toMatchObject({ state: 'settled' });

  const delivery = deliveryRef('what-does-it-say', editor.roleId).id;
  expect(f.row('occupancy.attempt', starting.round.attemptId)).toMatchObject({ state: 'terminated' });
  expect(f.row('execution.mailInput', delivery)?.attemptId).toBeNull();
  expect(f.row('conversations.roundDelivery', delivery)).toMatchObject({ state: 'nextRound' });
  expect(f.systemMessages()).toEqual([]);
  expect(f.wake()).toBe('pending');
  const incoming = f.open(editor, scope, repo, false, { ...account, accountRef });
  expect(incoming.round.occupancyGeneration).toBe(starting.round.occupancyGeneration + 1);
  expect(incoming.intent.messageIds).toEqual(['what-does-it-say']);
  expect(incoming.frame.inputs[0]).toMatchObject({ kind: 'occurrence', prompt: expect.stringContaining('- what-does-it-say') });
});

it('raises an owner reminder when stopping the original process fails, retries on next schedule, and clears it once handed over', async () => {
  const f = setup();
  f.post(scope, 'orphan', repo, editor);
  const lost = f.open(editor, scope, repo);
  const id = lost.round.attemptId;
  f.write(tx => markUnconfirmed(tx, { attemptId: id, reason: 'Driver connection closed' }));
  const baseCommit = worldCommit(f.writer, world, owner);
  const stopFailed = Promise.withResolvers<void>();
  const handedOver = Promise.withResolvers<void>();
  const commit: typeof baseCommit = (method, run, caller) => {
    const value = baseCommit(method, run, caller);
    if (method === 'execution.processStopFailed') stopFailed.resolve();
    if (method === 'execution.handOver') handedOver.resolve();
    return value;
  };
  const options = { instance: host, launch: 'new-engine', buildId: 'build', previous: [],
    endpoint: { instanceRoot: '', instanceId: host.instanceId }, build: { buildId: 'build', artifactDigest: '1'.repeat(64) } } as Start;
  const state = { active: true, closing: false, relinquished: false };
  let failStop = true;
  const releaseTree = vi.fn(async () => { if (failStop) throw new Error('process still alive'); });
  const scheduler = mailSchedule({ options, world, db: f.db, state, commit, committed: { postMessage() {} },
    forget() {}, liveControls: new Map(), releaseTree, wake: async () => {} });
  try {
    // Without hostLost (and seat still pointing here), startup recovery leaves reattachable rounds untouched.
    scheduler.recover();
    expect(releaseTree).not.toHaveBeenCalled();
    expect(f.row('occupancy.attempt', id)).toMatchObject({ state: 'needsReconciliation' });

    f.write(tx => tx.apply({ rows: [{ ref: { domain: 'execution.reconnect', id }, expectedVersion: 0, next: { version: 1, value: { hostLost: true } } }] }));
    scheduler.recover();
    await stopFailed.promise;
    expect(f.row('owner-inbox.item', processStopFailedItemId(id))).toMatchObject({ status: 'open' });
    expect(releaseTree).toHaveBeenCalledTimes(1);
    expect(f.row('occupancy.attempt', id)).toMatchObject({ state: 'needsReconciliation' });
    expect(f.row('execution.mailInput', deliveryRef('orphan', editor.roleId).id)?.attemptId).toBe(id);
    expect(f.wake()).not.toBe('pending');
    expect(f.systemMessages()).toEqual([expect.objectContaining({
      itemId: processStopFailedItemId(id),
      kind: 'execution.processStopFailed',
      category: 'reminder',
      state: 'active',
      body: 'editor 这一轮的进程停不下来',
    })]);

    // Next schedule retries stopping the tree; once stopped, handover commits and clears the reminder.
    failStop = false;
    scheduler.schedule();
    await handedOver.promise;
    expect(f.row('occupancy.attempt', id)).toMatchObject({ state: 'terminated' });
    expect(releaseTree).toHaveBeenCalledTimes(2);
    expect(f.row('execution.mailInput', deliveryRef('orphan', editor.roleId).id)?.attemptId).toBeNull();
    expect(f.wake()).toBe('pending');
    expect(f.row('owner-inbox.item', processStopFailedItemId(id))).toMatchObject({ status: 'resolved' });
    expect(f.systemMessages()).toEqual([expect.objectContaining({
      itemId: processStopFailedItemId(id),
      kind: 'execution.processStopFailed',
      category: 'reminder',
      state: 'cleared',
    })]);
  } finally {
    scheduler.close();
  }
});

it('closes out an adopted vendor turn on unknown outcome after stopping the tree, and lets the seat open a new round', async () => {
  const f = running();
  f.report({ kind: 'driver.terminal', target: f.target, header: header('end-parent'), state: 'completed', sourceRef: 'end-parent', finalText: 'done' });
  const profile = { accountRef: f.frame.permit.binding.accountRef, accountConfigVersion: f.frame.permit.binding.accountConfigVersion,
    executable: '/bin/claude', configDir: '/config', model: 'base', driverVersion: 'test', currency: 'USD', estimatedMicros: 20,
    estimateSource: 'estimate', windows: [{ windowId: 'w', reservedBps: 1 }] };
  f.write(tx => {
    const ref = accountProfileSnapshotRef(profile);
    if (!tx.readRow(ref)) put(tx, ref, { contents: canonicalOwnerJSON(profile) });
    put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { tree: f.frame.tree, driverLaunchId: 'host-1', link, capabilities: {} });
  });
  const idle = new Map<string, IdleRound>([[editor.roleId, { tree: f.frame.tree, generation: 1, proxyHeader: f.frame.header,
    configuration: 'same', systemPrompt: 'prompt', through: 0, cliSecret: 'secret', occupancyGeneration: f.round.occupancyGeneration }]]);
  f.report({ kind: 'driver.vendorTurn', header: header('turn-started'), session: f.session, target: f.target,
    vendorTurnId: 'vendor/turn-lost', event: 'started', cause: { taskIds: ['task-1'], runIds: ['task-1'] }, sourceRef: 'turn-started' });
  const plan = f.write(tx => prepareAdoption({ db: f.db, idle, prepareWake: prepareMailWake }, tx, editor));
  if (typeof plan !== 'object') throw new Error('Expected vendor turn adoption plan');
  const { intent } = plan;
  const dispatch = f.write(tx => prepareDispatch(tx, intent, link, 'build'))!;
  const adoptedId = intent.round.attemptId;
  const target = { round: intent.round, vendorSessionId: f.target.vendorSessionId, vendorConnectionGeneration: 1 };
  f.write(tx => {
    confirmTree(tx, adoptedId, link, { kind: 'tree.identity', tree: dispatch.frame.tree,
      header: { ...dispatch.challenge.header, sender: host, receiver: host }, challenge: dispatch.challenge.challenge,
      bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
      proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
    consumeOpenPermit(tx, f.budget, dispatch.frame.permit);
    ingestInterventionReport(f.db, tx, f.budget, link, dispatch.frame.tree, { kind: 'driver.formPending', header: header('form-W'),
      target, session: f.session, vendorRequestId: 'form-req', parameterDigest: 'params', sourceRef: 'form-W',
      fields: [{ kind: 'text', fieldId: 'q', label: 'confirm?' }] });
    markUnconfirmed(tx, { attemptId: adoptedId, reason: 'Driver connection closed' });
  });
  expect(f.row('occupancy.attempt', adoptedId)).toMatchObject({ state: 'needsReconciliation' });
  const formItem = JSON.stringify(['execution.formPending', JSON.stringify([adoptedId, 'form-req'])]);
  expect(f.row('owner-inbox.item', formItem)).toMatchObject({ status: 'open' });
  const releaseTree = vi.fn(async () => {});
  const schedule = vi.fn();
  const options = { instance: host, launch: 'engine-adopted', buildId: 'build', previous: [],
    endpoint: { instanceRoot: '', instanceId: host.instanceId }, build: { buildId: 'build', artifactDigest: '1'.repeat(64) } } as Start;
  const ok = await handOverAttempt({ db: f.db, options, state: { closing: false, relinquished: false },
    commit: worldCommit(f.writer, world, owner), schedule, releaseTree }, adoptedId);
  expect(ok).toBe(true);
  expect(releaseTree).toHaveBeenCalledTimes(1);
  expect(f.row('occupancy.attempt', adoptedId)).toMatchObject({ state: 'terminated' });
  expect(f.row('budget.reservation', intent.intentId)).toMatchObject({ state: 'settled' });
  expect(f.row('owner-inbox.item', formItem)).toMatchObject({ status: 'resolved' });
  expect(f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='execution.handOver'").get()?.n).toBe(0);
  expect(schedule).toHaveBeenCalledTimes(1);

  f.post(scope, 'after-adopted-loss', repo, editor);
  const fresh = f.open(editor, scope, repo);
  expect(fresh.intent.messageIds).toEqual(['after-adopted-loss']);
});

it.each(['workspace unavailable before send', 'lost connection after permit consumption'] as const)(
  'reschedules an unsent wake or hands over a sent one after %s', async failure => {
  const unsent = failure === 'workspace unavailable before send';
  const root = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'rd-handover-open-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const f = setup(fixture(borrowMemoryWorldDb(world, false).db));
  const writer = worldTransactions(f.db, world, checkPlacementWrite);
  const commit = worldCommit(writer, world, owner);
  let accountRef = '';
  writer.commit({ protocolMajor: 1, commandId: 'register', method: 'test.register', target: world, params: {} }, owner, tx => {
    const registered = registerAccount(tx, { execution: host, driverId: 'claude', configRef: 'c', authMode: 'subscription' });
    tx.apply(registered.changes);
    accountRef = registered.result.accountRef;
    return { commandId: 'register', commitSequence: tx.commitSequence, result: {}, status: 'applied' };
  });
  f.write(tx => tx.apply(accountBindingChange({
    role: editor, scope, selection: { accountRef, model: account.model }, version: 1, occupancyGeneration: 0,
  })));
  writeFileSync(join(root, 'execution.json'), JSON.stringify({
    accounts: { c: { driverId: 'claude', authMode: 'subscription', executable: '/bin/false', configDir: root,
      model: account.model, accountConfigVersion: '1', driverVersion: '1.0', currency: 'USD', estimatedMicros: 20,
      estimateSource: 'estimate', windows: [{ windowId: 'w', reservedBps: 1 }] } },
  }));
  f.post(scope, 'open-failure-letter', repo, editor);
  const options = { instance: host, launch: 'open-fail-launch', buildId: 'build', previous: [],
    endpoint: { instanceRoot: root, instanceId: host.instanceId }, build: { buildId: 'build', artifactDigest: '1'.repeat(64) } } as Start;
  mkdirSync(socketDirectory(options.endpoint), { recursive: true });
  const sockPath = localIpcPath(socketDirectory(options.endpoint), 'dispatch-' + options.launch + '.sock');
  const server = createServer(conn => {
    let buf = '';
    let stage = 0;
    let challengeHeader!: { protocolMajor: number; sender: typeof host; receiver: typeof host; engineLaunchId: string; connectionGeneration: number; requestId: string };
    let openPermit: unknown;
    conn.on('data', chunk => {
      buf += chunk.toString('utf8');
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (stage === 0) {
          if (unsent) {
            conn.end(JSON.stringify({ method: 'unconfirmed', params: { reason: 'WORKSPACE_UNAVAILABLE' } }) + '\n');
            return;
          }
          stage = 1;
          challengeHeader = { ...msg.challenge.header, sender: host, receiver: host };
          openPermit = msg.open.permit;
          conn.write(JSON.stringify({
            id: 'cp', method: 'report', params: {
              kind: 'driver.checkpoint', tree: msg.open.tree, header: challengeHeader, challenge: msg.challenge.challenge,
              driverLaunchId: 'host-open-fail', positions: [],
              capabilities: { permissionReply: false, formReply: false, interrupt: false, intervene: false,
                stopSubagent: false, accountProbe: false, accountIdentityAnchor: false },
            },
          }) + '\n');
        } else if (stage === 1 && msg.id === 'cp') {
          stage = 2;
          conn.write(JSON.stringify({ id: 'consume', method: 'consume', params: openPermit }) + '\n');
        } else if (stage === 2 && msg.id === 'consume') {
          stage = 3;
          conn.destroy();
        }
      }
    });
  });
  await new Promise<void>(resolve => server.listen(sockPath, resolve));
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
  const committed = new BroadcastChannel('handover-open-fail');
  onTestFinished(() => committed.close());
  const state = { active: true, closing: false, relinquished: false };
  const liveControls = new Map();
  const schedule = vi.fn();
  const releaseTree = vi.fn(async () => {});
  const controlForRound = roundControls({ options, db: f.db, commit, state, committed, liveControls, schedule });
  const deps = {
    options, world, db: f.db, commit, state, idle: new Map(), sockets: new Set<Socket>(), liveControls,
    tools: {} as never, sessions: {} as never, committed, controlForRound, schedule, releaseTree,
    probes: { pending: () => undefined, observe() {}, recover: async () => undefined } as never,
    prepareWake: prepareMailWake,
    messages: new Map(Object.entries({ ...roundLinkMessages, ...roundPermitMessages, ...roundReportMessages })),
  };
  await expect(wake(deps, editor)).rejects.toThrow(unsent ? 'WORKSPACE_UNAVAILABLE' : 'Driver connection closed');
  expect(releaseTree).toHaveBeenCalledTimes(unsent ? 0 : 1);
  const attempts = f.db.prepare("SELECT id FROM current_rows WHERE domain='occupancy.attempt'").all().map(r => String(r.id));
  expect(attempts).toHaveLength(1);
  const attemptId = attempts[0]!;
  expect(f.row('occupancy.attempt', attemptId)).toMatchObject({ state: unsent ? 'released' : 'terminated' });
  const delivery = deliveryRef('open-failure-letter', editor.roleId).id;
  expect(f.row('execution.mailInput', delivery)?.attemptId).toBeNull();
  if (unsent) {
    expect(f.row('execution.handOver', delivery)).toBeUndefined();
    expect(f.row('conversations.roundDelivery', delivery)).toMatchObject({
      state: 'queued', reasonCode: 'workspaceUnavailable', retryAtMs: expect.any(Number),
    });
    await new Promise<void>(resolve => setImmediate(resolve));
  } else expect(f.row('execution.handOver', delivery)).toMatchObject({ fromAttemptId: attemptId, count: 1 });
  expect(f.wake()).toBe('pending');
  expect(schedule).toHaveBeenCalledTimes(1);
});

it('keeps markUnconfirmed synchronous while stopping the tree and handing over asynchronously via schedule() with in-flight deduplication', async () => {
  const f = running();
  f.post(scope, 'reconnect-letter', repo, editor);
  const mail = f.write(tx => takeHarnessMail(f.db, tx, f.round, link, 'inRound'))!;
  f.write(tx => recordMailSend(tx, mail, { state: 'possiblySent', sourceRef: 'host/write' }));
  const id = f.round.attemptId;
  const committed = new BroadcastChannel('handover-reconnect');
  onTestFinished(() => committed.close());
  const gate = Promise.withResolvers<void>();
  const releaseStarted = Promise.withResolvers<void>();
  const releaseTree = vi.fn(() => { releaseStarted.resolve(); return gate.promise; });
  const woke = Promise.withResolvers<void>();
  const wakeRole = vi.fn(async () => { woke.resolve(); });
  const baseCommit = worldCommit(f.writer, world, owner);
  const handedOver = Promise.withResolvers<void>();
  const commit: typeof baseCommit = (method, run, caller) => {
    const value = baseCommit(method, run, caller);
    if (method === 'execution.handOver') handedOver.resolve();
    return value;
  };
  const options = { instance: host, launch: 'reconnect-engine', buildId: 'build', previous: [],
    endpoint: { instanceRoot: '', instanceId: host.instanceId }, build: { buildId: 'build', artifactDigest: '1'.repeat(64) } } as Start;
  const state = { active: true, closing: false, relinquished: false };
  const scheduler = mailSchedule({ options, world, db: f.db, state, commit, committed,
    forget() {}, liveControls: new Map(), releaseTree, wake: wakeRole });
  onTestFinished(() => scheduler.close());
  const actions = roundWriterActions({ db: f.db, commit,
    identity: { world, writerEpoch: 2, engineLaunchId: 'replacement', build: { buildId: 'build', artifactDigest: 'b'.repeat(64) } },
    root: '', liveControls: new Map(), controlForRound: (() => { throw new Error('unused'); }) as never,
    tools: {} as never, sessions: {} as never, committed, schedule: scheduler.schedule });
  const observation = actions.registerHostObservation!({
    round: f.round, tree: f.frame.tree, connectionGeneration: 1, engineLaunchId: f.frame.header.engineLaunchId,
  });
  const result = actions.markUnconfirmed!({ observation, reason: 'Original host exited' });
  expect(result).toEqual({ outcome: 'applied' });
  expect(f.row('occupancy.attempt', id)).toMatchObject({ state: 'needsReconciliation' });
  expect(f.row('execution.reconnect', id)).toMatchObject({ hostLost: true });
  await releaseStarted.promise;
  expect(releaseTree).toHaveBeenCalledTimes(1);

  // Concurrent schedule sweeps must deduplicate while releaseTree is still in flight.
  scheduler.schedule();
  const duplicate = handOverOrphanedRounds({ db: f.db, options, state, commit, schedule: scheduler.schedule, releaseTree });
  expect(releaseTree).toHaveBeenCalledTimes(1);
  gate.resolve();
  await duplicate;
  await handedOver.promise;
  expect(f.row('occupancy.attempt', id)).toMatchObject({ state: 'terminated' });
  expect(releaseTree).toHaveBeenCalledTimes(1);
  expect(f.row('execution.mailInput', deliveryRef('reconnect-letter', editor.roleId).id)?.attemptId).toBeNull();
  expect(f.row('execution.mailInput', deliveryRef('start', editor.roleId).id)?.attemptId).toBe(id);
  expect(f.row(mailWakeupRef(editor).domain, mailWakeupRef(editor).id)?.status).toBe('pending');
  await woke.promise;
  expect(wakeRole).toHaveBeenCalledWith(editor, undefined, undefined);
});

it('skips closed seats and retired temporary workers during startup cleanup', async () => {
  const f = setup();
  const temp = { ...world, roleId: 'temp-worker' };
  f.write(tx => {
    f.configure(tx, temp, scope, '临时', 1);
  });
  f.post(scope, 'closed-seat-letter', repo, editor);
  const closedOpen = f.open(editor, scope, repo);
  f.post(scope, 'retired-worker-letter', repo, temp);
  const retiredOpen = f.open(temp, scope, repo);
  f.write(tx => {
    markUnconfirmed(tx, { attemptId: closedOpen.round.attemptId, reason: 'host lost', hostLost: true });
    put(tx, { domain: 'occupancy.placement', id: editor.roleId }, { state: 'closed' });
    markUnconfirmed(tx, { attemptId: retiredOpen.round.attemptId, reason: 'host lost', hostLost: true });
    put(tx, { domain: 'organization.worker', id: temp.roleId }, { role: temp, version: 1, archived: true });
  });
  const releaseTree = vi.fn(async () => {});
  const options = { instance: host, launch: 'cleanup-engine', buildId: 'build', previous: [],
    endpoint: { instanceRoot: '', instanceId: host.instanceId }, build: { buildId: 'build', artifactDigest: '1'.repeat(64) } } as Start;
  await handOverOrphanedRounds({ db: f.db, options, state: { closing: false, relinquished: false },
    commit: worldCommit(f.writer, world, owner), schedule() {}, releaseTree });
  expect(releaseTree).not.toHaveBeenCalled();
  expect(f.row('occupancy.attempt', closedOpen.round.attemptId)).toMatchObject({ state: 'needsReconciliation' });
  expect(f.row('occupancy.attempt', retiredOpen.round.attemptId)).toMatchObject({ state: 'needsReconciliation' });
});

it('skips handover commit and stop-failed reminder when seat, worker, or attempt changes while releaseTree is stalled', async () => {
  const cases: readonly { expectedAttemptState: string; mutate: (f: ReturnType<typeof setup>, id: string) => void }[] = [
    {
      expectedAttemptState: 'needsReconciliation',
      mutate: f => f.write(tx => put(tx, { domain: 'occupancy.placement', id: editor.roleId }, { state: 'pendingHandoff' })),
    },
    {
      expectedAttemptState: 'needsReconciliation',
      mutate: f => f.write(tx => put(tx, { domain: 'occupancy.placement', id: editor.roleId }, { state: 'closed' })),
    },
    {
      expectedAttemptState: 'needsReconciliation',
      mutate: f => f.write(tx => put(tx, { domain: 'organization.worker', id: editor.roleId },
        { role: editor, version: 1, archived: true })),
    },
    {
      expectedAttemptState: 'terminated',
      mutate: (f, id) => f.write(tx => {
        const attempt = tx.readRow({ domain: 'occupancy.attempt', id })!.value;
        put(tx, { domain: 'occupancy.attempt', id }, { ...attempt, state: 'terminated' });
      }),
    },
  ];

  for (const { expectedAttemptState, mutate } of cases) {
    for (const failStop of [false, true]) {
      const f = setup();
      f.post(scope, 'raced-letter', repo, editor);
      const lost = f.open(editor, scope, repo);
      const id = lost.round.attemptId;
      f.write(tx => markUnconfirmed(tx, { attemptId: id, reason: 'Driver connection closed' }));
      const gate = Promise.withResolvers<void>();
      const releaseTree = vi.fn(() => gate.promise);
      const schedule = vi.fn();
      const options = { instance: host, launch: 'race-engine', buildId: 'build', previous: [],
        endpoint: { instanceRoot: '', instanceId: host.instanceId }, build: { buildId: 'build', artifactDigest: '1'.repeat(64) } } as Start;
      const pending = handOverAttempt({ db: f.db, options, state: { closing: false, relinquished: false },
        commit: worldCommit(f.writer, world, owner), schedule, releaseTree }, id);
      expect(releaseTree).toHaveBeenCalledTimes(1);

      mutate(f, id);
      if (failStop) gate.reject(new Error('process still alive'));
      else gate.resolve();

      expect(await pending).toBe(false);
      expect(f.row('occupancy.attempt', id)).toMatchObject({ state: expectedAttemptState });
      const delivery = deliveryRef('raced-letter', editor.roleId).id;
      expect(f.row('execution.mailInput', delivery)?.attemptId).toBe(id);
      expect(f.row('execution.handOver', delivery)).toBeUndefined();
      expect(f.wake()).not.toBe('pending');
      expect(f.row('owner-inbox.item', processStopFailedItemId(id))).toBeUndefined();
      expect(f.systemMessages()).toEqual([]);
      expect(schedule).not.toHaveBeenCalled();
    }
  }
});
