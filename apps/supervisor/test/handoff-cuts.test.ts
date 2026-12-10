import { copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const fd = await actual.open(...args);
      fd.sync = async () => {};
      return fd;
    },
  };
});
vi.mock('@rawdesk/process-platform/files', async original => ({
  ...(await original<typeof import('@rawdesk/process-platform/files')>()),
  replaceFile: (from: string, to: string) => rename(from, to),
  syncDirectory: async () => {},
}));
import type { Activation, BuildTarget, ExecutionState, SignedBuild, UpdateTicket, WriterIdentity } from '@rawdesk/contracts/update';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { RuntimeSupervisor } from '../src/runtime/rollback.js';
import { selectDirectory, selectedDirectory, versionDirectory } from '../src/runtime/launcher.js';
import type { Cut, RuntimePorts } from '../src/runtime/select.js';

const instance = { deviceId: 'mac', instanceId: 'sample' };
const world = { ...instance, worldId: 'inc' };
const old = { buildId: 'first', artifactDigest: 'a'.repeat(64) };
const candidate = { buildId: 'next', artifactDigest: 'c'.repeat(64) };
const previousWriter: WriterIdentity = { world, build: old, engineLaunchId: 'launch-1', writerEpoch: 1 };
const updateId = 'update-one';
const ticket: UpdateTicket = {
  updateId, world, target: { kind: 'pullRequestMerge', pullRequest: { repository: 'example/rawdesk', number: 3 },
    headSha: '1'.repeat(40), targetBranch: 'main', strategy: 'merge' }, bindingDigest: '2'.repeat(64),
  consumption: { actionId: 'merge', approvalId: 'approval', commandId: 'command', decisionId: 'decision',
    consumptionId: 'consumed', consumedAtMs: 1, dispatchState: 'possiblySent' },
  mergeReceipt: { actionId: 'merge', consumptionId: 'consumed', state: 'confirmed', evidenceRef: 'remote', resultCommit: '3'.repeat(40) },
};
const prepared = { ticket, candidate, previousWriter, nextEngineLaunchId: 'launch-2', initiatingRoleId: 'ceo' };
const caller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });

async function setup(interrupt?: Cut, loseReply = false) {
  const temp = await mkdtemp(join(tmpdir(), 'handoff-'));
  const root = join(temp, instance.instanceId);
  const database = join(root, 'worlds/world-inc/world.sqlite');
  await mkdir(dirname(database), { recursive: true });
  const db = new DatabaseSync(database);
  cleanup.push(async () => {
    try { db.close(); }
    finally { await rm(temp, { recursive: true, force: true }); }
  });
  for (const build of [old, candidate]) {
    const version = join(root, versionDirectory(build));
    await mkdir(version, { recursive: true });
    if (process.platform === 'win32') {
      await mkdir(join(version, 'bin'));
      await copyFile(nativeProgram(), nativeProgram(version));
    }
  }
  await selectDirectory(root, old);
  db.exec('CREATE TABLE execution (snapshot TEXT); CREATE TABLE mail (message TEXT); CREATE TABLE prepared (launch TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO execution VALUES (?)').run(JSON.stringify({ writer: previousWriter, updateId }));
  const read = (): ExecutionState => JSON.parse(String(db.prepare('SELECT snapshot FROM execution').get()!.snapshot));
  const save = (state: ExecutionState) => db.prepare('UPDATE execution SET snapshot = ?').run(JSON.stringify(state));
  const committed: Activation[] = [];
  const failures: Array<Record<string, unknown>> = [];
  const rollbackEvents: Array<{ writer: WriterIdentity; updateId: string; commandId: string }> = [];
  const prepareRollback: RuntimePorts['prepareRollback'] = async target => {
    expect(target.database).toBe(database);
    expect(target.versionRoot).toBe(join(root, versionDirectory(old)));
    const previous = new DatabaseSync(database, { readOnly: true });
    try { expect((previous.prepare('SELECT message FROM mail').get() as { message?: string } | undefined)?.message).toBe('in-flight'); }
    finally { previous.close(); }
    // Model the writer's committed preparation of this particular launch.
    db.prepare('INSERT OR IGNORE INTO prepared VALUES (?)').run(target.engineLaunchId);
    return { updateId: target.updateId, previousWriter: target.writer, nextBuild: target.build, nextEngineLaunchId: target.engineLaunchId };
  };
  let cut: Cut | undefined = interrupt;
  const target = { platform: process.platform, arch: process.arch } as BuildTarget;
  const format = process.platform === 'darwin' ? {} : { artifactDigestFormat: 'portable-v2' as const, executablePaths: [] };
  const ports: RuntimePorts = {
    activation: {
      async handoff(request) {
        expect(request.previousWriter).toEqual(read().writer);
        return { ...request, ticketId: 'ticket-' + request.nextEngineLaunchId, commitSequence: 9,
          proxyWatermarks: [], expiresAtMs: Date.now() + 10000 };
      },
      async acquire(ticket) {
        const writer = { world, build: ticket.nextBuild, engineLaunchId: ticket.nextEngineLaunchId,
          writerEpoch: ticket.previousWriter.writerEpoch + 1 };
        save({ ...read(), writer });
        return { ticketId: ticket.ticketId, updateId, writer };
      },
      async activate(selection) {
        expect(selection.writer).toEqual(read().writer);
        expect(await selectedDirectory(root)).toBe(versionDirectory(selection.writer.build));
        const activation = { updateId, writer: selection.writer, commitSequence: committed.length + 10 };
        committed.push(activation);
        save({ ...read(), activation });
        if (loseReply) { loseReply = false; throw new Error('activation reply lost'); }
        return activation;
      },
      async readExecution(address, id) {
        expect(address).toEqual(world);
        expect(id).toBe(updateId);
        return read();
      },
    },
    async verify(build): Promise<SignedBuild> {
      return { manifest: { build, sourceRepository: 'example/rawdesk', sourceTree: '4'.repeat(40),
        sourceCommit: ticket.mergeReceipt.resultCommit, ...target, ...format, engineVersion: 1,
        ...(build.buildId === candidate.buildId && { update: { updateId, firstBaselineDigest: '5'.repeat(64) } }) },
        proof: { manifestDigest: '6'.repeat(64), publicKeyRef: 'fixture', signature: 'fixture' } };
    },
    registerWriter: async () => {},
    recordRollback: async (writer, id, source) => { rollbackEvents.push({ writer, updateId: id, commandId: source.commandId }); },
    running: async () => undefined,
    activated: async () => {},
    prepareRollback,
    probe: async () => {},
    notifyFailure: async failure => { failures.push(failure); },
    async cut(boundary) {
      if (boundary === cut) { cut = undefined; throw new Error('interrupted at ' + boundary); }
    },
  };
  const supervisor = (handoffMs = 5000) => new RuntimeSupervisor(root, instance, ports,
    { observationMs: 0, probeIntervalMs: 1, handoffMs });
  return { supervisor, root, db, ports, committed, failures, rollbackEvents, prepareRollback, read, save };
}

it('reads acquired epoch without activation, then rolls the selected launch back on the live database', async () => {
  const f = await setup('pointerSelected');
  await expect(f.supervisor().select(prepared)).rejects.toThrow('interrupted at pointerSelected');
  const recovered = f.supervisor();
  const selected = await recovered.status(updateId);
  expect(selected).toMatchObject({ updateId, stage: 'selected', writer: { writerEpoch: 2 } });
  expect(selected.activation).toBeUndefined();
  expect(f.committed).toHaveLength(0);
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  expect((await recovered.resume()).stage).toBe('healthy');
  expect(await selectedDirectory(f.root)).toBe(versionDirectory(candidate));

  const rollback = { protocolMajor: 1, commandId: 'rollback-1', method: 'runtime.rollback', target: instance, params: {} };
  const receipt = await recovered.handle(rollback, caller);
  expect(receipt).toMatchObject({ status: 'applied', result: { stage: 'rolledBack', writer: { build: old, writerEpoch: 3 } } });
  expect(await f.supervisor().handle(rollback, caller)).toEqual(receipt);
  const repeated = { ...rollback, commandId: 'rollback-already-healthy' };
  const acknowledged = await f.supervisor().handle(repeated, caller);
  expect(await f.supervisor().handle(repeated, caller)).toEqual(acknowledged);
  expect(f.rollbackEvents.map(event => event.commandId)).toEqual([rollback.commandId, repeated.commandId]);
  expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual([2, 3]);
  expect(await selectedDirectory(f.root)).toBe(versionDirectory(old));
});

it('completes and publishes rollback before trying the old writer, then fills its missing event on a later read', async () => {
  const f = await setup();
  const runtime = f.supervisor();
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  await runtime.select(prepared);
  const command = { protocolMajor: 1, commandId: 'old-build-rollback', method: 'runtime.rollback', target: instance, params: { updateId } };
  const delivered: Array<{ build: WriterIdentity['build']; commandId: string }> = [];
  let acceptRollback = false;
  f.ports.recordRollback = async (writer, _update, source) => {
    expect(await selectedDirectory(f.root)).toBe(versionDirectory(old));
    if (!acceptRollback) throw { error: { code: 'INVALID_ARGUMENT' } };
    delivered.push({ build: writer.build, commandId: source.commandId });
  };
  const receipt = await runtime.handle(command, caller);
  expect(receipt).toMatchObject({ status: 'applied', result: { stage: 'rolledBack' } });
  const second = { ...command, commandId: 'after-return' };
  expect(await runtime.handle(second, caller)).toMatchObject({ status: 'applied', result: { stage: 'rolledBack' } });
  expect(await selectedDirectory(f.root)).toBe(versionDirectory(old));

  acceptRollback = true;
  const recovered = f.supervisor();
  const read = { ...command, method: 'runtime.updateStatus', commandId: 'read-after-recovery' };
  expect(await recovered.handle(read, caller)).toMatchObject({ stage: 'rolledBack' });
  await recovered.resume();
  await recovered.handle(read, caller);
  expect(delivered).toEqual([]);

  const state = f.read();
  f.save({ ...state, writer: { ...state.writer, build: candidate, engineLaunchId: 'updated-writer', writerEpoch: 4 } });
  await recovered.handle(read, caller);
  expect(delivered).toEqual([
    { build: candidate, commandId: command.commandId },
    { build: candidate, commandId: second.commandId },
  ]);
  expect(await recovered.handle(command, caller)).toEqual(receipt);
  await recovered.handle(read, caller);
  expect(delivered).toHaveLength(2);
});

it('retries a transient rollback event failure after the writer restarts on the same build and epoch', async () => {
  const f = await setup();
  const runtime = f.supervisor();
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  await runtime.select(prepared);
  const command = { protocolMajor: 1, commandId: 'rollback-event-retry', method: 'runtime.rollback', target: instance, params: { updateId } };
  let failOnce = true;
  const delivered: typeof f.rollbackEvents = [];
  f.ports.recordRollback = async (writer, id, source) => {
    if (failOnce) { failOnce = false; throw { error: { code: 'HOST_OFFLINE' } }; }
    delivered.push({ writer, updateId: id, commandId: source.commandId });
  };
  expect(await runtime.handle(command, caller)).toMatchObject({ status: 'applied', result: { stage: 'rolledBack' } });
  expect(delivered).toEqual([]);

  const recovered = f.supervisor();
  await recovered.readStatus(updateId);
  await recovered.readStatus(updateId);
  expect(delivered).toEqual([]);

  const state = f.read();
  const writer = { ...state.writer, engineLaunchId: 'restarted-healthy-writer' };
  f.save({ ...state, writer });
  expect(await recovered.readStatus(updateId)).toMatchObject({ stage: 'rolledBack', writer });
  expect(delivered).toEqual([{ writer, updateId, commandId: command.commandId }]);
  await recovered.readStatus(updateId);
  expect(delivered).toHaveLength(1);
});

it('queries the original update after a lost activation reply and observes the recovered candidate without a UI', async () => {
  const f = await setup('activationReplyLost', true);
  await expect(f.supervisor().select(prepared)).rejects.toThrow('interrupted at activationReplyLost');
  const recovered = f.supervisor();
  const status = await recovered.handle({ protocolMajor: 1, commandId: 'read', method: 'runtime.updateStatus',
    target: instance, params: { updateId } }, caller);
  expect(status).toMatchObject({ updateId, stage: 'activated', writer: { writerEpoch: 2 }, activation: { writer: { writerEpoch: 2 } } });
  expect(f.committed).toHaveLength(1);
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  f.ports.probe = async () => { throw new Error('candidate exited'); };
  const rollback = await recovered.resume();
  expect(rollback).toMatchObject({ stage: 'rolledBack', reason: 'Error: candidate exited', writer: { writerEpoch: 3, build: old } });
  expect(f.failures).toEqual([expect.objectContaining({ updateId, outcome: 'failed', reason: 'Error: candidate exited', writer: expect.objectContaining({ writerEpoch: 2 }) })]);
  expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual([2, 3]);
  expect(await selectedDirectory(f.root)).toBe(versionDirectory(old));
});

it('keeps a healthy epoch after an engine restart and hands off from the new launch on rollback', async () => {
  const f = await setup();
  expect((await f.supervisor().select(prepared)).stage).toBe('healthy');
  const before = f.read();
  const rollback = { protocolMajor: 1, commandId: 'rollback-after-restart',
    method: 'runtime.rollback', target: instance, params: { updateId } };
  f.save({ ...before, writer: { ...before.writer, writerEpoch: before.writer.writerEpoch + 1 } });
  await expect(f.supervisor().handle(rollback, caller)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });

  const restarted = { ...before.writer, engineLaunchId: 'restarted-candidate' };
  f.save({ ...before, writer: restarted });

  const recovered = f.supervisor();
  const status = await recovered.status(updateId);
  expect(status).toMatchObject({ stage: 'healthy', writer: restarted, activation: before.activation });
  expect(await recovered.resume()).toEqual(status);

  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  const receipt = await recovered.handle(rollback, caller);
  expect(receipt).toMatchObject({ status: 'applied', result: { stage: 'rolledBack', writer: { build: old, writerEpoch: 3 } } });
  const rolledBack = f.read();
  expect(rolledBack.writer).toMatchObject({ build: old, writerEpoch: 3 });
  expect(rolledBack.writer.engineLaunchId).not.toBe(restarted.engineLaunchId);
  f.save({ ...rolledBack, writer: { ...rolledBack.writer, engineLaunchId: 'restarted-old' } });
  expect(await f.supervisor().resume()).toMatchObject({ stage: 'rolledBack', writer: { engineLaunchId: 'restarted-old' } });
  expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual([2, 3]);
  expect(await selectedDirectory(f.root)).toBe(versionDirectory(old));
});

it('waits for a late acquire while the issued ticket is still valid', async () => {
  const f = await setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const acquire = f.ports.activation.acquire;
  f.ports.activation.acquire = async ticket => {
    entered.resolve();
    await release.promise;
    return acquire(ticket);
  };
  vi.useFakeTimers();
  try {
    const selecting = f.supervisor(20).select(prepared);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(100);
    release.resolve();
    expect(await selecting).toMatchObject({ stage: 'healthy', writer: { build: candidate, writerEpoch: 2 } });
    expect(await selectedDirectory(f.root)).toBe(versionDirectory(candidate));
    expect(f.committed).toHaveLength(1);
    expect(f.failures).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it.each([true, false])('reconciles a stalled activation at ticket expiry (committed: %s)', async committed => {
  const f = await setup();
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  const entered = Promise.withResolvers<void>();
  const { activate } = f.ports.activation;
  f.ports.activation.activate = async selection => {
    if (selection.writer.build.buildId !== candidate.buildId) return activate(selection);
    if (committed) await activate(selection);
    entered.resolve();
    return new Promise<Activation>(() => {});
  };
  f.ports.cut = async boundary => {
    // Consume nine seconds of the ten-second ticket before requesting activation.
    if (boundary === 'pointerSelected' && f.read().writer.build.buildId === candidate.buildId) {
      await vi.advanceTimersByTimeAsync(9000);
    }
  };
  vi.useFakeTimers();
  try {
    const runtime = f.supervisor();
    let settled = false;
    const selecting = runtime.select(prepared).finally(() => { settled = true; });
    await entered.promise;
    const queuedRollback = committed ? undefined : runtime.handle({ protocolMajor: 1, commandId: 'waiting-rollback',
      method: 'runtime.rollback', target: instance, params: { updateId } }, caller);
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const status = await selecting;
    expect(status).toMatchObject(committed
      ? { stage: 'healthy', writer: { build: candidate, writerEpoch: 2 } }
      : { stage: 'rolledBack', writer: { build: old, writerEpoch: 3 } });
    if (queuedRollback) {
      expect(await queuedRollback).toMatchObject({ status: 'applied', result: { stage: 'rolledBack', writer: { writerEpoch: 3 } } });
    }
    expect(await selectedDirectory(f.root)).toBe(versionDirectory(committed ? candidate : old));
    expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual(committed ? [2] : [3]);
    expect(f.failures).toHaveLength(committed ? 0 : 1);
  } finally { vi.useRealTimers(); }
});

it.each(['handoff', 'acquire', 'activate'] as const)('retries a rollback %s timeout with a new healthy launch', async phase => {
  const f = await setup();
  const runtime = f.supervisor(20);
  expect((await runtime.select(prepared)).stage).toBe('healthy');
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  const stalled = Promise.withResolvers<void>();
  const control = f.ports.activation;
  const original = { ...control };
  const wait = () => { stalled.resolve(); return new Promise<never>(() => {}); };
  let timedOut = false;
  if (phase === 'handoff') control.handoff = req => {
    if (!timedOut) { timedOut = true; return wait(); }
    return original.handoff(req);
  };
  if (phase === 'acquire') control.acquire = async t => {
    const acquired = await original.acquire(t);
    if (!timedOut) { timedOut = true; return wait(); }
    return acquired;
  };
  if (phase === 'activate') control.activate = s => {
    if (!timedOut) { timedOut = true; return wait(); }
    return original.activate(s);
  };
  const healthyLaunchId = f.read().writer.engineLaunchId;
  vi.useFakeTimers();
  try {
    const rollback = runtime.handle({ protocolMajor: 1, commandId: 'rollback-retry',
      method: 'runtime.rollback', target: instance, params: { updateId } }, caller);
    await stalled.promise;
    const stalledLaunchId = f.read().writer.engineLaunchId;
    await vi.advanceTimersByTimeAsync(phase === 'handoff' ? 20 : 10000);
    expect(await rollback).toMatchObject({ status: 'applied', result: { stage: 'rolledBack', writer: { build: old } } });
    const finalWriter = f.read().writer;
    expect(finalWriter.engineLaunchId).not.toBe(healthyLaunchId);
    if (phase !== 'handoff') expect(finalWriter.engineLaunchId).not.toBe(stalledLaunchId);
    expect(finalWriter).toMatchObject({ build: old, writerEpoch: phase === 'handoff' ? 3 : 4 });
    expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual(phase === 'handoff' ? [2, 3] : [2, 4]);
    expect(await selectedDirectory(f.root)).toBe(versionDirectory(old));
    expect(await runtime.status(updateId)).toMatchObject({ stage: 'rolledBack', observation: { outcome: 'rolledBack' } });
    expect(f.failures).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it('rebinds a rollback retry when the activated candidate restarts after handoff times out', async () => {
  const f = await setup();
  const runtime = f.supervisor(20);
  expect((await runtime.select(prepared)).stage).toBe('healthy');
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  const stalled = Promise.withResolvers<void>();
  const control = f.ports.activation;
  const handoff = control.handoff;
  let timedOut = false;
  control.handoff = req => {
    if (!timedOut) { timedOut = true; stalled.resolve(); return new Promise<never>(() => {}); }
    return handoff(req);
  };
  const prepare = f.prepareRollback;
  const restarted = { ...f.read().writer, engineLaunchId: 'restarted-during-rollback' };
  let preparedCount = 0;
  f.ports.prepareRollback = async target => {
    const result = await prepare(target);
    // Restart after the retry's preparation commits, before its ordered read.
    if (++preparedCount === 2) f.save({ ...f.read(), writer: restarted });
    return result;
  };
  vi.useFakeTimers();
  try {
    const rollback = runtime.handle({ protocolMajor: 1, commandId: 'rollback-restart',
      method: 'runtime.rollback', target: instance, params: { updateId } }, caller);
    await stalled.promise;
    await vi.advanceTimersByTimeAsync(20);
    expect(await rollback).toMatchObject({ status: 'applied',
      result: { stage: 'rolledBack', writer: { build: old, writerEpoch: 3 } } });
    expect(f.read().writer).toMatchObject({ build: old, writerEpoch: 3 });
    expect(f.read().writer.engineLaunchId).not.toBe(restarted.engineLaunchId);
    expect(f.rollbackEvents.at(-1)).toMatchObject({ writer: { writerEpoch: 3 }, updateId, commandId: 'rollback-restart' });
    expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual([2, 3]);
    expect(await selectedDirectory(f.root)).toBe(versionDirectory(old));
  } finally { vi.useRealTimers(); }
});

it('keeps the selection revoked and reuses the prepared launch after the writer acknowledgement is lost', async () => {
  const f = await setup('pointerSelected');
  await expect(f.supervisor().select(prepared)).rejects.toThrow('interrupted at pointerSelected');
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  const request = { protocolMajor: 1, commandId: 'rollback-cut', method: 'runtime.rollback', target: instance, params: { updateId } };
  const prepare = f.prepareRollback;
  let failOnce = true;
  f.ports.prepareRollback = async target => {
    if (failOnce) {
      failOnce = false;
      const duringPrepare = await f.supervisor().status(updateId);
      expect(duringPrepare.selection).toBeUndefined();
      expect(duringPrepare).toMatchObject({ stage: 'prepared', writer: { engineLaunchId: prepared.nextEngineLaunchId } });
      expect(await selectedDirectory(f.root)).toBe(versionDirectory(candidate));
      await prepare(target);
      throw new Error('lost prepared reply');
    }
    return prepare(target);
  };
  await expect(f.supervisor().handle(request, caller)).rejects.toThrow('lost prepared reply');
  expect((await f.supervisor().resume()).stage).toBe('rolledBack');
  expect(f.db.prepare('SELECT count(*) AS count FROM prepared').get()?.count).toBe(1);
  expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual([3]);
  expect(await selectedDirectory(f.root)).toBe(versionDirectory(old));
  expect(await f.supervisor().handle(request, caller)).toMatchObject({ status: 'applied', result: { stage: 'rolledBack' } });
});
