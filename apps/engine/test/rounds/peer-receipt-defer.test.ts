import { randomUUID } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import { afterAll, expect, it, vi } from 'vitest';
import { consumePermit } from '@rawdesk/budget/reserve';
import { rejectRound } from '@rawdesk/command-runtime/admit-round';
import type { Receipt, RoleAddress } from '@rawdesk/contracts/base';
import { returnUnsentDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { wake } from '../../src/execution/open-round.js';
import { reconcileRetiredLaunch } from '../../src/execution/prepare-round.js';
import { consumeAwaitingPeerReceipt, consumeAwaitingRoleReceipt } from '../../src/execution/round-admission.js';
import { budgetFor } from '../../src/execution/round-config.js';
import { mailSchedule } from '../../src/execution/schedule.js';
import { attemptRef, intentRef, put, requeueUnsentMail, type MailIntent } from '../../src/execution/wake.js';
import { createSessionIdentity } from '../../src/mcp/identity.js';
import { createSessionTools } from '../../src/mcp/server.js';
import { publicGroups } from '../../src/runtime/operation-groups.js';
import { editor } from '../support/world.js';
import { drainPlacementPool, execution, setup, unused } from '../handoff/peer-placement-fixture.js';

afterAll(() => { drainPlacementPool(); });

function applied(receipt: Receipt) {
  expect(receipt).toMatchObject({ status: 'applied' });
  if ('error' in receipt) throw Error(receipt.error.location);
  return receipt.result;
}

function createScheduler(
  f: ReturnType<typeof setup>,
  hooks?: {
    wrapWake?: (run: () => Promise<void | 'retry'>) => Promise<void | 'retry'>;
    wrapReconcile?: (run: () => Promise<void | 'retry'>) => Promise<void | 'retry'>;
  },
) {
  const committed = new BroadcastChannel(randomUUID());
  const deps = {
    ...f.deps,
    committed,
    sockets: new Set<import('node:net').Socket>(),
    liveControls: new Map(),
    sessions: createSessionIdentity(unused, unused),
    tools: createSessionTools(publicGroups, new Map()),
    messages: new Map(),
    controlForRound: unused,
    probes: { observe: unused, pending: () => undefined, recover: unused },
    schedule: () => scheduled.schedule(),
  };
  const scheduled = mailSchedule({
    ...deps,
    forget: unused,
    liveControls: new Map(),
    wake: (role, intent, occurrence) => {
      const run = () => wake(deps, role, intent, occurrence);
      return hooks?.wrapWake ? hooks.wrapWake(run) : run();
    },
    reconcileRetired: launch => {
      const run = () => reconcileRetiredLaunch(deps, launch);
      return hooks?.wrapReconcile ? hooks.wrapReconcile(run) : run();
    },
  });
  return {
    ...scheduled,
    close() {
      scheduled.close();
      committed.close();
    },
  };
}

function settleRound(f: ReturnType<typeof setup>, index: number, generation = 1) {
  const { launch } = f.frames[index]!;
  const { permit, header } = launch;
  const attemptId = permit.binding.round.attemptId;
  f.commit('consumeAndTerminal', tx => {
    tx.apply(consumePermit(tx, permit));
    put(tx, { domain: 'execution.peerReceipt', id: attemptId }, { state: 'accepted', requestId: header.requestId });
    put(tx, { domain: 'execution.vendorRound', id: attemptId }, {
      round: permit.binding.round,
      vendorSessionId: 'session-1',
      vendorConnectionGeneration: generation,
    });
    const attempt = tx.readRow(attemptRef(attemptId))!.value as Record<string, unknown>;
    put(tx, attemptRef(attemptId), {
      ...attempt,
      state: 'idle',
      inputState: 'consumed',
      terminalSourceId: 'terminal-' + index,
    });
    tx.apply(budgetFor().settle(tx, permit.consumptionId, {
      kind: 'driver.terminal',
      header: { ...header, receiver: header.sender, sender: header.receiver },
      target: { round: permit.binding.round, vendorSessionId: 'session-1', vendorConnectionGeneration: generation },
      state: 'completed',
      sourceRef: 'terminal-' + index,
    }));
  });
}

it('opens the second round at once after peerReceipt (accepted) lands and clears the idle 5s timer', async () => {
  const f = setup();
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  vi.useFakeTimers();
  const s = createScheduler(f);
  try {
    expect(f.post(editor, 'm1').status).toBe('received');
    s.schedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(1);
    // Queued open returned accepted before consume, so one 5s retry timer is armed initially.
    expect(vi.getTimerCount()).toBe(1);

    settleRound(f, 0, 1);
    s.schedule();
    // Receipt landed with no deferred seat left: idle 5s timer must be cleared immediately.
    expect(vi.getTimerCount()).toBe(0);

    expect(f.post(editor, 'm2').status).toBe('received');
    s.schedule();
    await vi.advanceTimersByTimeAsync(0);
    // Second round opens immediately without waiting 5000ms.
    expect(f.frames).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(1);

    settleRound(f, 1, 2);
    s.schedule();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    s.close();
    vi.useRealTimers();
  }
});

it('clears seat deferral when queued open later receives a rejected peerReceipt or loses its unreceipted launch', async () => {
  const f = setup();
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  vi.useFakeTimers();
  const s = createScheduler(f);
  try {
    // 1. Rejected peerReceipt releases deferred seat immediately so the requeued letter opens at once.
    expect(f.post(editor, 'retry-after-reject').status).toBe('received');
    s.schedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    const first = f.frames[0]!.launch;
    const attempt1 = first.permit.binding.round.attemptId;
    f.commit('peerRejected', tx => {
      const rejection = {
        kind: 'driver.openRejected' as const,
        dispatch: 'notSent' as const,
        attemptId: attempt1,
        permitId: first.permit.permitId,
        header: {
          ...first.header,
          sender: first.header.receiver,
          receiver: first.header.sender,
        },
        error: {
          code: 'PROTOCOL_UNSUPPORTED' as const,
          retry: 'none' as const,
          location: 'execution.openRound',
          correlationId: first.header.requestId,
        },
      };
      tx.apply(rejectRound(tx, first, rejection));
      const intent = tx.readRow(intentRef(attempt1))!.value as MailIntent;
      requeueUnsentMail(tx, intent);
      for (const messageId of intent.messageIds) {
        if (!tx.readRow(roundDeliveryRef(messageId, intent.round.role))?.value.round) continue;
        const change = returnUnsentDelivery(tx, messageId, intent.round);
        if (change) tx.apply(change);
      }
      put(tx, { domain: 'execution.peerReceipt', id: attempt1 }, { state: 'rejected', requestId: first.header.requestId });
    });
    s.schedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(2);
    settleRound(f, 1, 1);
    s.schedule();
    expect(vi.getTimerCount()).toBe(0);

    // 2. Removing the unreceipted original launch (replaced seat without pending receipt) also clears deferral immediately.
    expect(f.post(editor, 'pre-replace').status).toBe('received');
    s.schedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(1);

    const pendingLaunch = f.frames[2]!.launch;
    const pendingAttempt = pendingLaunch.permit.binding.round.attemptId;
    f.commit('dropAwaitingAttempt', tx => {
      tx.apply(rejectRound(tx, pendingLaunch, {
        kind: 'driver.openRejected',
        dispatch: 'notSent',
        attemptId: pendingAttempt,
        permitId: pendingLaunch.permit.permitId,
        header: { ...pendingLaunch.header, sender: pendingLaunch.header.receiver, receiver: pendingLaunch.header.sender },
        error: { code: 'PROTOCOL_UNSUPPORTED', retry: 'none', location: 'execution.openRound', correlationId: pendingLaunch.header.requestId },
      }));
      const intent = tx.readRow(intentRef(pendingAttempt))!.value as MailIntent;
      requeueUnsentMail(tx, intent);
      for (const messageId of intent.messageIds) {
        if (!tx.readRow(roundDeliveryRef(messageId, intent.round.role))?.value.round) continue;
        const change = returnUnsentDelivery(tx, messageId, intent.round);
        if (change) tx.apply(change);
      }
    });
    f.link.contextCapacity = { model: 'remote-model', contextTokens: 20000, outputReserveTokens: 1000, estimateMarginTokens: 1000 };
    applied(await f.run('occupancy.replace', editor, { ...f.params, occupancyGeneration: 1, carryContext: true }));
    s.schedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(4);
    expect(f.frames[3]!.launch.permit.binding.round.occupancyGeneration).toBe(2);
    settleRound(f, 3, 1);
    s.schedule();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    s.close();
    vi.useRealTimers();
  }
});

it('preserves the 5s retry backoff for offline disconnect and resume.sourceTree refusals', async () => {
  const f = setup();
  const worker = applied(await f.run('organization.spawnWorker', editor, { ...f.spawn, ...f.params })).role as RoleAddress;
  vi.useFakeTimers();
  const s = createScheduler(f);
  try {
    // Establish one settled round first, ensuring no leftover 5s timer stays armed before disconnect.
    expect(f.post(worker, 'r1').status).toBe('received');
    s.schedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(1);
    settleRound(f, 0, 1);
    s.schedule();
    expect(vi.getTimerCount()).toBe(0);

    // Offline disconnect must still defer for the full 5000ms backoff.
    f.behavior.online = false;
    expect(f.post(worker, 'offline').status).toBe('received');
    s.schedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    const connectsBefore = f.connects.length;
    f.behavior.online = true;
    await vi.advanceTimersByTimeAsync(4900);
    expect(f.connects).toHaveLength(connectsBefore);
    expect(f.frames).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(200);
    expect(f.connects.length).toBeGreaterThan(connectsBefore);
    expect(f.frames).toHaveLength(2);
    settleRound(f, 1, 2);
    s.schedule();
    expect(vi.getTimerCount()).toBe(0);

    // execution.resume.sourceTree writes a rejected peerReceipt, yet its sourceTree retry must still wait 5000ms.
    const open = f.deps.peer!.open.bind(f.deps.peer);
    let rejectSourceTree = true;
    f.deps.peer!.open = async (channel, frame, context) => {
      if (!rejectSourceTree) return open(channel, frame, context);
      rejectSourceTree = false;
      await open(channel, frame, context);
      const { header, permit } = frame.launch;
      return {
        launch: frame.launch,
        state: 'rejected',
        rejection: {
          kind: 'driver.openRejected',
          dispatch: 'notSent',
          attemptId: permit.binding.round.attemptId,
          permitId: permit.permitId,
          header: {
            protocolMajor: 1,
            sender: channel.execution,
            receiver: { deviceId: channel.world.deviceId, instanceId: channel.world.instanceId },
            requestId: header.requestId,
            engineLaunchId: channel.engineLaunchId,
            connectionGeneration: channel.connectionGeneration,
          },
          error: {
            code: 'WRITE_CONFLICT',
            retry: 'none',
            location: 'execution.resume.sourceTree',
            correlationId: header.requestId,
          },
        },
      };
    };
    const lookup = f.deps.peer!.lookup.bind(f.deps.peer);
    let retired = false;
    f.deps.peer!.lookup = async (channel, original) => {
      f.behavior.reject = retired;
      const found = await lookup(channel, original);
      f.behavior.reject = false;
      return found.state === 'rejected' && retired ? { ...found, sourceRetired: true } : found;
    };

    expect(f.post(worker, 'source-tree-wait').status).toBe('received');
    s.schedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(1);

    retired = true;
    await vi.advanceTimersByTimeAsync(4900);
    expect(f.lookups).toHaveLength(0);
    expect(f.frames).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.lookups).toHaveLength(1);
    expect(f.frames).toHaveLength(4);
  } finally {
    s.close();
    vi.useRealTimers();
  }
});

it('does not back off the new generation seat or leak old awaitingPeerReceipts on mid-open occupancy.replace', async () => {
  const f = setup();
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  vi.useFakeTimers();
  const s = createScheduler(f);
  try {
    const baseOpen = f.deps.peer!.open.bind(f.deps.peer);
    let releaseFirstOpen!: () => void;
    let interceptFirst = true;
    f.deps.peer!.open = async (channel, frame, context) => {
      const outcome = await baseOpen(channel, frame, context);
      if (interceptFirst) {
        interceptFirst = false;
        await new Promise<void>(resolve => { releaseFirstOpen = resolve; });
      }
      return outcome;
    };

    expect(f.post(editor, 'gen1-in-flight').status).toBe('received');
    s.schedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(1);
    const gen1Attempt = f.frames[0]!.launch.permit.binding.round.attemptId;

    // Replace the seat while gen-1 peer.open is still in flight, then queue gen-2 mail immediately.
    f.link.contextCapacity = { model: 'remote-model', contextTokens: 20000, outputReserveTokens: 1000, estimateMarginTokens: 1000 };
    applied(await f.run('occupancy.replace', editor, { ...f.params, occupancyGeneration: 1, carryContext: true }));
    expect(f.post(editor, 'gen2-immediate').status).toBe('received');

    releaseFirstOpen();
    await vi.advanceTimersByTimeAsync(0);

    // Gen-2 opens without waiting 5000ms on a stale gen-1 deferral, and gen-1 attempt is not leaked.
    expect(f.frames).toHaveLength(2);
    expect(f.frames[1]!.launch.permit.binding.round.occupancyGeneration).toBe(2);
    expect(consumeAwaitingPeerReceipt(f.deps.db, gen1Attempt)).toBe(false);
    expect(consumeAwaitingRoleReceipt(f.deps.db, editor.roleId)).toBeUndefined();

    // Settling both attempts leaves zero retry timers.
    settleRound(f, 0, 1);
    settleRound(f, 1, 1);
    s.schedule();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    s.close();
    vi.useRealTimers();
  }
});

it('records awaitingPeerReceipts only when remoteReceipt observation is authenticated received', async () => {
  const f = setup();
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  vi.useFakeTimers();
  const s = createScheduler(f);
  try {
    expect(f.post(editor, 'initial-open').status).toBe('received');
    s.schedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(1);
    const launch1 = f.frames[0]!.launch;
    const attempt1 = launch1.permit.binding.round.attemptId;

    // Retire gen 1 so subsequent checks invoke remoteReceipt via reconcileRetiredLaunch without auto-consuming.
    f.link.contextCapacity = { model: 'remote-model', contextTokens: 20000, outputReserveTokens: 1000, estimateMarginTokens: 1000 };
    applied(await f.run('occupancy.replace', editor, { ...f.params, occupancyGeneration: 1, carryContext: true }));
    expect(consumeAwaitingPeerReceipt(f.deps.db, attempt1)).toBe(false);

    // 1. execution.peerAdmission.link already exists from the initial open, yet lookup returns unknown: must NOT mark awaitingReceipt.
    f.behavior.known = false;
    expect(await reconcileRetiredLaunch(f.deps, launch1)).toBe('retry');
    expect(consumeAwaitingPeerReceipt(f.deps.db, attempt1)).toBe(false);
    expect(consumeAwaitingRoleReceipt(f.deps.db, editor.roleId)).toBeUndefined();

    // 2. Authenticated received lookup DOES record awaitingReceipt until consumed.
    f.behavior.known = true;
    expect(await reconcileRetiredLaunch(f.deps, launch1)).toBe('retry');
    expect(consumeAwaitingPeerReceipt(f.deps.db, attempt1)).toBe(true);
    expect(consumeAwaitingPeerReceipt(f.deps.db, attempt1)).toBe(false);

    // 3. lookup returns accepted, but device trust rotates in-flight so settle fails authentication: must NOT mark awaitingReceipt.
    const baseLookup = f.deps.peer!.lookup.bind(f.deps.peer);
    let breakAuthInFlight = true;
    const originalTrust = f.commit('readTrust', tx => tx.readRow(trustRef(execution))!.value);
    f.deps.peer!.lookup = async (channel, original) => {
      const outcome = await baseLookup(channel, original);
      if (breakAuthInFlight) {
        breakAuthInFlight = false;
        f.commit('rotateTrust', tx => put(tx, trustRef(execution), { ...originalTrust, connectionGeneration: 2 }));
      }
      return outcome;
    };
    expect(await reconcileRetiredLaunch(f.deps, launch1)).toBe('retry');
    expect(consumeAwaitingPeerReceipt(f.deps.db, attempt1)).toBe(false);
  } finally {
    s.close();
    vi.useRealTimers();
  }
});

it('keeps newer byRole attempt tracking when an older generation reconcileRetired finishes before gen-2 wake settles', async () => {
  const f = setup();
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  vi.useFakeTimers();

  let holdGen2Wake = false;
  let onGen2AfterWake: (() => Promise<void>) | undefined;
  let resolveReconcile!: () => void;
  const reconcileDone = new Promise<void>(resolve => { resolveReconcile = resolve; });
  let resolveGen2WakeDone!: () => void;
  const gen2WakeDone = new Promise<void>(resolve => { resolveGen2WakeDone = resolve; });
  let interceptReconcile = false;

  const s = createScheduler(f, {
    async wrapWake(run) {
      const result = await run();
      if (holdGen2Wake && onGen2AfterWake) {
        holdGen2Wake = false;
        await onGen2AfterWake();
        queueMicrotask(() => queueMicrotask(() => resolveGen2WakeDone()));
      }
      return result;
    },
    async wrapReconcile(run) {
      const result = await run();
      if (interceptReconcile) {
        interceptReconcile = false;
        resolveReconcile();
      }
      return result;
    },
  });

  try {
    // 1. Open gen-1 attempt1 cleanly.
    expect(f.post(editor, 'm1-gen1').status).toBe('received');
    s.schedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(1);
    const attempt1 = f.frames[0]!.launch.permit.binding.round.attemptId;

    // 2. Replace seat to gen-2 so attempt1 becomes retired while remaining starting/unreceipted.
    f.link.contextCapacity = { model: 'remote-model', contextTokens: 20000, outputReserveTokens: 1000, estimateMarginTokens: 1000 };
    applied(await f.run('occupancy.replace', editor, { ...f.params, occupancyGeneration: 1, carryContext: true }));

    // Hold gen-1 reconcileRetired lookup until gen-2 remoteReceipt has written byRole(gen=2).
    const baseLookup = f.deps.peer!.lookup.bind(f.deps.peer);
    let holdFirstLookup = true;
    let releaseGen1Lookup!: () => void;
    let markLookupEntered!: () => void;
    const lookupEntered = new Promise<void>(resolve => { markLookupEntered = resolve; });
    f.deps.peer!.lookup = async (channel, original) => {
      const outcome = await baseLookup(channel, original);
      if (holdFirstLookup) {
        holdFirstLookup = false;
        const gate = new Promise<void>(resolve => { releaseGen1Lookup = resolve; });
        markLookupEntered();
        await gate;
      }
      return outcome;
    };

    // After gen-2 wake finishes remoteReceipt (writing byRole gen=2) and before launch.then consumes it:
    // replace seat again to gen-3, let gen-1 reconcileRetired complete, then resume gen-2 wake.then.
    holdGen2Wake = true;
    interceptReconcile = true;
    onGen2AfterWake = async () => {
      applied(await f.run('occupancy.replace', editor, { ...f.params, occupancyGeneration: 2, carryContext: true }));
      expect(f.post(editor, 'm3-gen3').status).toBe('received');
      await lookupEntered;
      releaseGen1Lookup();
      await reconcileDone;
    };

    expect(f.post(editor, 'm2-gen2').status).toBe('received');
    s.schedule();
    await gen2WakeDone;

    expect(f.frames).toHaveLength(2);
    const attempt2 = f.frames[1]!.launch.permit.binding.round.attemptId;
    expect(f.frames[1]!.launch.permit.binding.round.occupancyGeneration).toBe(2);

    // Gen-1 reconcileRetired must NOT have overwritten byRole(gen=2), so launch(gen-2).then consumed attempt2
    // BEFORE setImmediate(schedule) can even inspect retired attempts.
    expect(consumeAwaitingPeerReceipt(f.deps.db, attempt2)).toBe(false);
    expect(consumeAwaitingRoleReceipt(f.deps.db, editor.roleId)).toBeUndefined();

    // Flushing setImmediate(schedule) opens gen-3 immediately cleanly.
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(3);
    expect(f.frames[2]!.launch.permit.binding.round.occupancyGeneration).toBe(3);
    expect(consumeAwaitingPeerReceipt(f.deps.db, attempt1)).toBe(false);
  } finally {
    vi.clearAllTimers();
    s.close();
    vi.useRealTimers();
  }
});
