import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import type { Activation, BuildTarget, ExecutionState, SignedBuild, UpdateTicket, WriterIdentity } from '@rawdesk/contracts/update';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { RuntimeSupervisor } from '../src/runtime/rollback.js';
import { selectDirectory, selectedDirectory, versionDirectory } from '../src/runtime/launcher.js';
import { readJournal, type Cut, type RuntimePorts } from '../src/runtime/select.js';

const instance = { deviceId: 'mac', instanceId: 'sample' };
const company = { ...instance, companyId: 'inc' };
const old = { buildId: 'first', artifactDigest: 'a'.repeat(64) };
const candidate = { buildId: 'next', artifactDigest: 'c'.repeat(64) };
const previousWriter: WriterIdentity = { company, build: old, engineLaunchId: 'launch-1', writerEpoch: 1 };
const updateId = 'update-one';
const ticket: UpdateTicket = {
  updateId, company, target: { kind: 'pullRequestMerge', pullRequest: { repository: 'example/rawdesk', number: 3 },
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
  const database = join(root, 'companies/company-inc/company.sqlite');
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
  const activated = vi.fn<RuntimePorts['activated']>(async () => {});
  const prepareRollback = vi.fn<RuntimePorts['prepareRollback']>(async target => {
    // The previous binary is offered the data that accumulated after handoff.
    expect(target.database).toBe(database);
    expect(target.versionRoot).toBe(join(root, versionDirectory(old)));
    const previous = new DatabaseSync(target.database, { readOnly: true });
    try { expect(previous.prepare('SELECT message FROM mail').get()?.message).toBe('in-flight'); }
    finally { previous.close(); }
    // Model the writer's committed preparation of this particular launch.
    db.prepare('INSERT OR IGNORE INTO prepared VALUES (?)').run(target.engineLaunchId);
    return { updateId: target.updateId, previousWriter: target.writer, nextBuild: target.build, nextEngineLaunchId: target.engineLaunchId };
  });
  let cut: Cut | undefined = interrupt;
  const target = { platform: process.platform, arch: process.arch } as BuildTarget;
  // update.json: manifests for platforms other than macOS declare the portable digest format.
  const format = process.platform === 'darwin' ? {} : { artifactDigestFormat: 'portable-v2' as const, executablePaths: [] };
  const ports: RuntimePorts = {
    activation: {
      async handoff(request) {
        expect(request.previousWriter).toEqual(read().writer);
        return { ...request, ticketId: 'ticket-' + request.nextEngineLaunchId, commitSequence: 9,
          proxyWatermarks: [], expiresAtMs: Date.now() + 10000 };
      },
      async acquire(ticket) {
        const writer = { company, build: ticket.nextBuild, engineLaunchId: ticket.nextEngineLaunchId,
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
        expect(address).toEqual(company);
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
    registerWriter: async () => {}, recordRollback: vi.fn(async () => {}), running: async () => undefined, activated, prepareRollback,
    probe: async () => {}, notifyFailure: vi.fn(async () => {}),
    async cut(boundary) {
      if (boundary === cut) { cut = undefined; throw new Error('interrupted at ' + boundary); }
    },
  };
  const supervisor = (handoffMs = 5000) => new RuntimeSupervisor(root, instance, ports,
    { observationMs: 0, probeIntervalMs: 1, handoffMs });
  return { supervisor, root, db, ports, committed, activated, prepareRollback, read, save };
}

it('reads acquired epoch without activation, then rolls the selected launch back on the live database', async () => {
  const f = await setup('pointerSelected');
  await expect(f.supervisor().select(prepared)).rejects.toThrow('interrupted at pointerSelected');
  const recovered = f.supervisor();
  const selected = await recovered.status(updateId);
  expect(selected).toMatchObject({ updateId, stage: 'selected', writer: { writerEpoch: 2 } });
  expect(selected.activation).toBeUndefined();
  expect(f.activated).not.toHaveBeenCalled();
  expect(f.committed).toHaveLength(0);
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  expect((await recovered.resume()).stage).toBe('healthy');

  const rollback = { protocolMajor: 1, commandId: 'rollback-1', method: 'runtime.rollback', target: instance, params: {} };
  const receipt = await recovered.handle(rollback, caller);
  expect(receipt).toMatchObject({ status: 'applied', result: { stage: 'rolledBack', writer: { build: old, writerEpoch: 3 } } });
  expect(await f.supervisor().handle(rollback, caller)).toEqual(receipt);
  const repeated = { ...rollback, commandId: 'rollback-already-healthy' };
  const acknowledged = await f.supervisor().handle(repeated, caller);
  expect(await f.supervisor().handle(repeated, caller)).toEqual(acknowledged);
  expect(vi.mocked(f.ports.recordRollback).mock.calls.map(([, , source]) => source.commandId)).toEqual([
    rollback.commandId, repeated.commandId,
  ]);
  expect(f.prepareRollback).toHaveBeenCalledTimes(1);
  expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual([2, 3]);
  expect(await selectedDirectory(f.root)).toBe(versionDirectory(old));
});

it('completes and publishes rollback before trying the old writer, then fills its missing event on a later read', async () => {
  const f = await setup();
  const runtime = f.supervisor();
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  await runtime.select(prepared);
  const command = { protocolMajor: 1, commandId: 'old-build-rollback', method: 'runtime.rollback', target: instance, params: { updateId } };
  const record = vi.mocked(f.ports.recordRollback);
  const events = new Set<string>();
  record.mockImplementation(async (_writer, _update, source) => {
    expect((await readJournal(f.root)).commands.find(c => c.key === source.key)?.result?.stage).toBe('rolledBack');
    expect(f.activated.mock.lastCall?.[0].stage).toBe('rolledBack');
    throw { error: { code: 'INVALID_ARGUMENT' } };
  });
  const receipt = await runtime.handle(command, caller);
  expect(receipt).toMatchObject({ status: 'applied', result: { stage: 'rolledBack' } });
  const second = { ...command, commandId: 'after-return' };
  expect(await runtime.handle(second, caller)).toMatchObject({ status: 'applied', result: { stage: 'rolledBack' } });
  expect(await selectedDirectory(f.root)).toBe(versionDirectory(old));
  const logs = (await readFile(join(f.root, 'logs/supervisor.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(logs).toContainEqual(expect.objectContaining({ commandId: command.commandId, result: 'INVALID_ARGUMENT' }));
  record.mockImplementation(async (_writer, _update, source) => { events.add(source.commandId); });
  const recovered = f.supervisor();
  const read = { ...command, method: 'runtime.updateStatus', commandId: 'read-after-recovery' };
  expect(await recovered.handle(read, caller)).toMatchObject({ stage: 'rolledBack' });
  await recovered.resume();
  await recovered.handle(read, caller);
  expect(events.size).toBe(0);
  expect(record).toHaveBeenCalledTimes(2);
  expect((await readFile(join(f.root, 'logs/supervisor.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(logs.length);
  const state = f.read();
  f.save({ ...state, writer: { ...state.writer, build: candidate, engineLaunchId: 'updated-writer', writerEpoch: 4 } });
  await recovered.handle(read, caller);
  expect(events).toEqual(new Set([command.commandId, second.commandId]));
  expect(record.mock.lastCall?.[0].build).toEqual(candidate);
  expect((await readJournal(f.root)).commands.every(c => c.eventRecorded)).toBe(true);
  record.mockClear();
  expect(await recovered.handle(command, caller)).toEqual(receipt);
  await recovered.handle(read, caller);
  expect(record).not.toHaveBeenCalled();
});

it('retries a transient rollback event failure after the writer restarts on the same build and epoch', async () => {
  const f = await setup();
  const runtime = f.supervisor();
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  await runtime.select(prepared);
  const command = { protocolMajor: 1, commandId: 'rollback-event-retry', method: 'runtime.rollback', target: instance, params: { updateId } };
  const record = vi.mocked(f.ports.recordRollback).mockRejectedValueOnce({ error: { code: 'HOST_OFFLINE' } });
  expect(await runtime.handle(command, caller)).toMatchObject({ status: 'applied', result: { stage: 'rolledBack' } });
  expect((await readJournal(f.root)).commands[0]?.eventRecorded).toBeUndefined();

  const recovered = f.supervisor();
  await recovered.readStatus(updateId);
  await recovered.readStatus(updateId);
  expect(record).toHaveBeenCalledTimes(1);

  const state = f.read();
  const writer = { ...state.writer, engineLaunchId: 'restarted-healthy-writer' };
  f.save({ ...state, writer });
  expect(await recovered.readStatus(updateId)).toMatchObject({ stage: 'rolledBack', writer });
  expect(record).toHaveBeenLastCalledWith(writer, updateId, expect.objectContaining({ commandId: command.commandId }));
  expect((await readJournal(f.root)).commands[0]?.eventRecorded).toBe(true);
  await recovered.readStatus(updateId);
  expect(record).toHaveBeenCalledTimes(2);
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
  expect(f.ports.notifyFailure).toHaveBeenCalledWith(expect.objectContaining({ updateId, outcome: 'failed',
    writer: expect.objectContaining({ writerEpoch: 2 }) }), 'ceo');
  expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual([2, 3]);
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
  expect(f.activated).toHaveBeenCalledTimes(1);

  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  const receipt = await recovered.handle(rollback, caller);
  expect(receipt).toMatchObject({ status: 'applied', result: { stage: 'rolledBack', writer: { build: old, writerEpoch: 3 } } });
  expect(f.prepareRollback).toHaveBeenCalledWith(expect.objectContaining({ writer: restarted }));
  const rolledBack = f.read();
  f.save({ ...rolledBack, writer: { ...rolledBack.writer, engineLaunchId: 'restarted-old' } });
  expect(await f.supervisor().resume()).toMatchObject({ stage: 'rolledBack', writer: { engineLaunchId: 'restarted-old' } });
  expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual([2, 3]);
  expect(f.activated).toHaveBeenCalledTimes(2);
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
    expect(f.prepareRollback).not.toHaveBeenCalled();
    expect(f.committed).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

it.each([true, false])('reconciles a stalled activation at ticket expiry (committed: %s)', async committed => {
  const f = await setup();
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  const entered = Promise.withResolvers<void>();
  const { activate } = f.ports.activation;
  const candidateActivation = vi.fn(async (selection: Parameters<typeof activate>[0]) => {
    if (committed) await activate(selection);
    entered.resolve();
    return new Promise<Activation>(() => {});
  });
  f.ports.activation.activate = selection => selection.writer.build.buildId === candidate.buildId
    ? candidateActivation(selection) : activate(selection);
  const lostReply = vi.fn();
  f.ports.cut = async boundary => {
    // Consume nine seconds of the ten-second ticket before requesting activation.
    if (boundary === 'pointerSelected' && f.read().writer.build.buildId === candidate.buildId) {
      await vi.advanceTimersByTimeAsync(9000);
    }
    if (boundary === 'activationReplyLost') lostReply();
  };
  vi.useFakeTimers();
  try {
    const runtime = f.supervisor();
    const selecting = runtime.select(prepared);
    await entered.promise;
    const queuedRollback = committed ? undefined : runtime.handle({ protocolMajor: 1, commandId: 'waiting-rollback',
      method: 'runtime.rollback', target: instance, params: { updateId } }, caller);
    await vi.advanceTimersByTimeAsync(999);
    expect(lostReply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const status = await selecting;
    expect(lostReply).toHaveBeenCalledOnce();
    expect(candidateActivation).toHaveBeenCalledOnce();
    expect(status).toMatchObject(committed
      ? { stage: 'healthy', writer: { build: candidate, writerEpoch: 2 } }
      : { stage: 'rolledBack', writer: { build: old, writerEpoch: 3 } });
    if (queuedRollback) {
      expect(await queuedRollback).toMatchObject({ status: 'applied', result: { stage: 'rolledBack', writer: { writerEpoch: 3 } } });
    }
    expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual(committed ? [2] : [3]);
    expect(f.ports.notifyFailure).toHaveBeenCalledTimes(committed ? 0 : 1);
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
  if (phase === 'handoff') control.handoff = vi.fn(original.handoff).mockImplementationOnce(wait);
  if (phase === 'acquire') control.acquire = vi.fn(original.acquire).mockImplementationOnce(async ticket => {
    await original.acquire(ticket);
    return wait(); // healthy acquired the epoch; pointer still names the candidate
  });
  if (phase === 'activate') control.activate = vi.fn(original.activate).mockImplementationOnce(wait);
  vi.useFakeTimers();
  try {
    const rollback = runtime.handle({ protocolMajor: 1, commandId: 'rollback-retry',
      method: 'runtime.rollback', target: instance, params: { updateId } }, caller);
    await stalled.promise;
    await vi.advanceTimersByTimeAsync(phase === 'handoff' ? 20 : 10000);
    expect(await rollback).toMatchObject({ status: 'applied', result: { stage: 'rolledBack', writer: { build: old } } });
    const launches = f.prepareRollback.mock.calls.map(([target]) => target.engineLaunchId);
    expect(new Set(launches).size).toBe(2);
    expect(f.read().writer.engineLaunchId).toBe(launches[1]);
    expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual(phase === 'handoff' ? [2, 3] : [2, 4]);
    expect((await readJournal(f.root)).updates[0]!.failure).toBeUndefined();
    expect(f.ports.notifyFailure).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('rebinds a rollback retry when the activated candidate restarts after handoff times out', async () => {
  const f = await setup();
  const runtime = f.supervisor(20);
  expect((await runtime.select(prepared)).stage).toBe('healthy');
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  const stalled = Promise.withResolvers<void>();
  const control = f.ports.activation;
  control.handoff = vi.fn(control.handoff).mockImplementationOnce(() => {
    stalled.resolve();
    return new Promise<never>(() => {});
  });
  const prepare = f.prepareRollback.getMockImplementation()!;
  const restarted = { ...f.read().writer, engineLaunchId: 'restarted-during-rollback' };
  f.prepareRollback.mockImplementationOnce(prepare).mockImplementationOnce(async target => {
    const receipt = await prepare(target);
    // Restart after the retry's preparation commits, before its ordered read.
    f.save({ ...f.read(), writer: restarted });
    return receipt;
  });
  vi.useFakeTimers();
  try {
    const rollback = runtime.handle({ protocolMajor: 1, commandId: 'rollback-restart',
      method: 'runtime.rollback', target: instance, params: { updateId } }, caller);
    await stalled.promise;
    await vi.advanceTimersByTimeAsync(20);
    expect(await rollback).toMatchObject({ status: 'applied',
      result: { stage: 'rolledBack', writer: { build: old, writerEpoch: 3 } } });
    expect(control.handoff).toHaveBeenLastCalledWith(expect.objectContaining({ previousWriter: restarted }));
    expect(f.ports.recordRollback).toHaveBeenCalledWith(expect.objectContaining({ writerEpoch: 3 }), updateId,
      { key: JSON.stringify([caller.source.deviceId, caller.principal, caller.subjectId, caller.sourceGeneration, 'rollback-restart']), commandId: 'rollback-restart' });
    expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual([2, 3]);
  } finally { vi.useRealTimers(); }
});

it('keeps the selection revoked and reuses the prepared launch after the writer acknowledgement is lost', async () => {
  const f = await setup('pointerSelected');
  await expect(f.supervisor().select(prepared)).rejects.toThrow('interrupted at pointerSelected');
  f.db.prepare('INSERT INTO mail VALUES (?)').run('in-flight');
  const request = { protocolMajor: 1, commandId: 'rollback-cut', method: 'runtime.rollback', target: instance, params: { updateId } };
  const prepare = f.prepareRollback.getMockImplementation()!;
  f.prepareRollback.mockImplementationOnce(async target => {
    const row = (await readJournal(f.root)).updates[0]!;
    expect(row.selection).toBeUndefined();
    expect(row.rollbackCut?.revoked?.writer.engineLaunchId).toBe(prepared.nextEngineLaunchId);
    await prepare(target);
    throw new Error('lost prepared reply');
  });
  await expect(f.supervisor().handle(request, caller)).rejects.toThrow('lost prepared reply');
  expect((await f.supervisor().resume()).stage).toBe('rolledBack');
  const launches = f.prepareRollback.mock.calls.map(([target]) => target.engineLaunchId);
  expect(launches).toEqual([f.read().writer.engineLaunchId, f.read().writer.engineLaunchId]);
  expect(f.db.prepare('SELECT count(*) AS count FROM prepared').get()?.count).toBe(1);
  expect(f.committed.map(entry => entry.writer.writerEpoch)).toEqual([3]);
  expect(await f.supervisor().handle(request, caller)).toMatchObject({ status: 'applied', result: { stage: 'rolledBack' } });
});
