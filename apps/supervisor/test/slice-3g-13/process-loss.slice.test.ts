import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { readProcessSnapshot } from '@rawdesk/process-platform/process-identity';
import { installApprovalPrograms } from '../stage-3/slice-7/approval-programs.js';
import { load, local, prepareLocal, rows, type Transaction } from '../stage-3/task-3g-13/fixture.js';
const [{ confirmTree, consumeOpenPermit }, { reconcileInterruptedOpens }, { worldCommit }, { roundWriterActions }] =
  await Promise.all(['apps/engine/src/execution/dispatch.ts', 'apps/engine/src/execution/round-admission.ts',
    'apps/engine/src/runtime/writer-commands.ts', 'apps/engine/src/execution/reconnect-actions.ts'].map(load));
const here = fileURLToPath(new URL('.', import.meta.url)), repo = fileURLToPath(new URL('../../../../', import.meta.url));

it.each([false, true])('reopens the world after killing the host, provider input crossed the boundary = %s', async sent => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-g13-exit-'));
  const path = join(dir, 'world.sqlite'), { world, owner, host, editor, business } = local;
  const open = () => openWorldDatabase({ path, world, testSkipFullfsync: true });
  let db = open();
  const child = fork(join(here, 'crash-host.mjs'), [], { execArgv: [], env: { HOME: dir, USERPROFILE: dir, TMPDIR: dir,
    SystemRoot: process.env.SystemRoot }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  const running = () => child.exitCode === null && child.signalCode === null;
  const packet = () => Promise.race([once(child, 'message').then(([value]) => value),
    exited.then(() => { throw Error('Host exited before the expected boundary'); })]);
  try {
    const f = local.fixture(db);
    expect(f.post(business('a'), 'original-mail', local.repo, editor).status).toBe('received');
    const { frame, challenge, intent } = prepareLocal(f, editor, 'original-attempt');
    const { permit, tree } = frame;
    const ready = packet();
    child.send({ frame, afterSend: sent, dir });
    expect(await ready).toEqual({ kind: 'ready' });
    const vendorInputs: string[] = [];
    if (sent) {
      const bin = join(dir, 'bin');
      await mkdir(bin);
      installApprovalPrograms(repo, bin);
      const processes = await readProcessSnapshot(dir);
      const agent = processes.get(child.pid!)!, proxy = processes.get(process.pid)!;
      expect(agent.parentPid).toBe(proxy.pid);
      f.write((tx: Transaction) => confirmTree(tx, intent.round.attemptId, { local: host, peer: host, ...frame.header },
        { kind: 'tree.identity', proxy, agent, header: challenge.header, challenge: challenge.challenge, tree, activeRound: intent.round,
          bootId: 'fixture-boot', executableDigest: 'a'.repeat(64), unconfirmedBytes: 0, positions: [], fileDescriptorLimit: 1024 }));
      const consuming = packet();
      child.send('original-tree-confirmed');
      expect(await consuming).toEqual({ kind: 'consume', permit });
      const sending = packet();
      child.send(f.write((tx: Transaction) => consumeOpenPermit(tx, f.budget, permit)));
      const input = await sending;
      expect(input).toMatchObject({ kind: 'provider-input', id: frame.header.requestId, inputs: [{ messageId: 'original-mail' }] });
      vendorInputs.push(input.id);
    }
    child.kill('SIGKILL');
    await exited;
    expect(() => process.kill(child.pid!, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
    if (sent) expect(JSON.parse(await readFile(join(dir, 'driver.json'), 'utf8')).admission).toMatchObject({ permit,
      receipt: { state: 'possiblySent', sourceRef: frame.header.requestId } });
    db.close();
    db = open();
    const commit = worldCommit(worldTransactions(db, world), world, owner);
    const writer = roundWriterActions({ db, commit, identity: { world, engineLaunchId: 'new-engine' },
      liveControls: new Map(), committed: { postMessage() {} }, schedule() {} });
    reconcileInterruptedOpens(db, commit, 'new-engine');
    const candidate = writer.reconnectRounds().rounds[0];
    if (sent) {
      const loss = { observation: candidate.observation, reason: 'Original process has exited' };
      expect(writer.markUnconfirmed(loss)).toEqual({ outcome: 'applied' });
      writer.markUnconfirmed(loss);
    }
    reconcileInterruptedOpens(db, commit, 'new-engine');
    expect(rows(db, 'budget.permitUse')).toHaveLength(sent ? 1 : 0);
    expect(rows(db, 'approvals.consumption')).toHaveLength(0);
    expect(rows(db, 'budget.reservation')).toMatchObject([{ state: sent ? 'settled' : 'released', permit }]);
    for (const b of rows(db, 'budget.ledger').filter(b => ['world','node'].includes(b.scope.kind)))
      expect(b).toMatchObject({ used: sent ? 20 : 0, reserved: 0 });
    expect(rows(db, 'occupancy.attempt')).toMatchObject([{ state: sent ? 'needsReconciliation' : 'released' }]);
    expect(rows(db, 'execution.mailInput')).toMatchObject([{ attemptId: sent ? intent.round.attemptId : null }]);
    expect(vendorInputs).toEqual(sent ? [permit.intentId] : []);
    const neighbor = { ...world, roleId: 'neighbor' };
    commit('fixture.neighbor', (tx: Transaction) => f.configure(tx, neighbor, business('a'), 'neighbor', 1));
    const writerAfterRestart = { db, budget: f.budget, write: (run: (tx: Transaction) => unknown) => commit('test.next', run) };
    const { execute } = await load('packages/command-runtime/src/execute.ts');
    const { mailHandlers } = await load('apps/engine/src/server.ts');
    expect(execute(worldTransactions(db, world), { protocolMajor: 1, commandId: 'neighbor', method: 'conversation.send', target: world,
      params: { ...business('a'), recipients: [neighbor], body: 'neighbor', messageId: 'next-mail', conversationId: 'desk/neighbor', workspace: local.repo } },
      owner, mailHandlers(join(repo, 'presets'), world)('conversation.send')).status).toBe('received');
    expect(prepareLocal(writerAfterRestart as Parameters<typeof prepareLocal>[0], neighbor, 'neighbor').frame.inputs[0].messageId).toBe('next-mail');
  } finally {
    if (running()) child.kill('SIGKILL');
    try { await exited; } finally { if (db.isOpen) db.close(); await rm(dir, { recursive: true, force: true }); }
  }
});
