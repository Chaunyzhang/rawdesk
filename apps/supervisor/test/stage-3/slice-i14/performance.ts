import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CommandEnvelope, WorldAddress, InstanceAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import type { engineAt } from '@rawdesk/device-transport/local';
import { mailboxPlatform, deliverySample } from '../../stage-2/task-wire/mailbox-platform.js';
import { expect, vi } from 'vitest';

type Client = ReturnType<typeof engineAt>;
const query = (client: Client, method: string, target: InstanceAddress, commandId = randomUUID()) =>
  client.query({ protocolMajor: 1, commandId, method, target, params: {} } as Parameters<Client['query']>[0]);
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s));

export async function measureFirstPage(client: Client, world: WorldAddress, root: string, started: number, written: number) {
  const role = { ...world, roleId: 'raw' };
  const reads: { method: string; commandId: string; returnedMs: number }[] = [];
  async function first(method: string, target: InstanceAddress) {
    const commandId = randomUUID();
    const result = await query(client, method, target, commandId);
    reads.push({ method, commandId, returnedMs: controlClockMs() });
    return result;
  }
  const [roster, workers, inbox, chat, occupancy] = await Promise.all([
    first('organization.read', { deviceId: world.deviceId, instanceId: world.instanceId }),
    first('organization.listWorkers', world), first('inbox.list', world),
    first('conversation.read', role), first('occupancy.status', role),
  ]);
  const read = Math.max(...reads.map(row => row.returnedMs));
  expect(roster.worlds[0].world).toEqual(world);
  expect([workers.workers, chat.entries]).toEqual([[], []]);
  expect(inbox.items).toEqual([]);
  expect(occupancy.commitSequence).toBeGreaterThan(0);
  // i10 routes the creation notice to system messages. Verify it outside the five-read timing window.
  const notices = await query(client, 'system.messages', world);
  expect(notices.messages).toContainEqual(expect.objectContaining({ kind: 'organization.changed', category: 'notification' }));
  const profile = lines(join(root, 'profile.jsonl'));
  const stamp = (stage: string) => Number(profile.find(p => p.stage === stage)?.at);
  const load = (stage: string) => {
    const db = profile.find(p => p.stage === stage);
    return db.at - profile.find(p => p.stage === 'workerSpawn' && p.worker === db.thread).at;
  };
  const segments = { write: written - started, firstReads: read - written, total: read - started,
    writerLoadAndOpen: load('writerDb'), readerLoadAndOpen: load('readerDb'), migrations: stamp('lastMigration') - stamp('writerDb'),
    writerAssembly: stamp('writerReady') - stamp('lastMigration'), presetAndReceipt: written - stamp('writerReady') };
  for (const ms of Object.values(segments)) expect(Number.isFinite(ms) && ms >= 0).toBe(true);
  console.info('I14 world', JSON.stringify(segments));
  return { world, startedMs: started, receiptMs: written, reads, segments };
}

export async function firstWorldPage(...args: Parameters<typeof measureFirstPage>) {
  await measureFirstPage(...args);
}

export type ProgressWait = <T>(files: string[], label: string, check: () => T) => Promise<T>;

export async function measureDeliveries(client: Client, world: WorldAddress, workspace: WorkspaceRef, db: DatabaseSync, root: string, hotCount: number, waitFor?: ProgressWait) {
  const waitProgress: ProgressWait = waitFor ?? ((_files, _label, check) => vi.waitFor(check, { timeout: 6000, interval: 10 }));
  const role = { ...world, roleId: 'raw' }, cfg = join(root, 'account');
  const scopeId = createHash('sha256').update(JSON.stringify([world.worldId, 'default', 'node', 'business'])).digest('hex');
  const completed = db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.terminalSourceId' IS NOT NULL");
  const samples: Record<string, number>[] = [];
  const evidence = [];
  const proxyForAttempt = db.prepare("SELECT value_json->>'$.identity.proxy.pid' AS pid FROM current_rows WHERE domain='execution.send' AND id=?");
  let nativeProxy: number | undefined;
  const sent: { startedMs: number; completedMs: number; command: CommandEnvelope<'conversation.send'>; receipt: Awaited<ReturnType<Client['command']>> }[] = [];
  let pid: number | undefined, proxy: number | undefined;
  for (let i = 0; i <= hotCount; i++) {
    const messageId = randomUUID();
    const command: CommandEnvelope<'conversation.send'> = { protocolMajor: 1, method: 'conversation.send', commandId: randomUUID(), target: world,
      params: { scope: 'node', scopeId, worldId: world.worldId, workspace, recipients: [role], mentions: [role],
        messageId, conversationId: 'timing', body: '计时样本' } };
    const startedMs = controlClockMs();
    const receipt = await client.command(command);
    expect(receipt).toMatchObject({ commandId: command.commandId, status: 'received', result: { messageId,
      deliveries: [expect.objectContaining({ messageId, recipient: role })] } });
    const prompt = await waitProgress([join(cfg, 'raw.ndjson')], 'raw prompt ' + (i + 1), () => {
      const prompts = lines(join(cfg, 'raw.ndjson')).filter(row => row.prompt);
      expect(prompts).toHaveLength(i + 1);
      return prompts[i]!;
    });
    pid ??= prompt.pid;
    proxy ??= prompt.proxy;
    expect([prompt.pid, prompt.proxy]).toEqual([pid, proxy]);
    writeFileSync(join(cfg, 'finish-' + prompt.prompt), '');
    await waitProgress([], 'completed attempt ' + (i + 1), () => expect(completed.get()!.n).toBe(i + 1));
    sent.push({ command, receipt, startedMs, completedMs: controlClockMs() });
  }
  // Read diagnostics after all sends. A background log flush must not pace the workload.
  const profile = lines(join(root, 'profile.jsonl'));
  for (const [i, { command, receipt, startedMs, completedMs }] of sent.entries()) {
    const { messageId } = command.params;
    const correlationId = createHash('sha256').update(JSON.stringify([world.worldId, messageId])).digest('hex');
    const stages = ['received', 'committed', 'openStarted', 'budgetReserved', 'dispatchCommitted', i ? 'sessionReused' : 'sessionIssued',
      'socketConnected', 'dispatched', 'hostReceived', 'driver.checkpoint', 'credentials', 'consume', 'confirm', 'stdinWritten'];
    const rows = await waitProgress([mailboxPlatform().deliveryLog(root)], 'delivery timing ' + (i + 1), () => {
      const log = readFileSync(mailboxPlatform().deliveryLog(root), 'utf8');
      const marks = deliverySample(log, correlationId);
      expect(marks).toBeDefined();
      const found = log.trim().split('\n').map(line => JSON.parse(line)).filter(row => row.correlationId === correlationId);
      expect(found.length).toBeGreaterThanOrEqual(stages.length);
      return found;
    });
    const sample: Record<string, number> = {};
    const times = stages.map(stage => {
      const match = rows.filter(row => row.stage === stage);
      expect(match, stage + ' for ' + messageId).toHaveLength(1);
      expect(Number.isFinite(match[0].atMs)).toBe(true);
      return Number(match[0].atMs);
    });
    expect(times[0]).toBeGreaterThanOrEqual(startedMs);
    expect(times.at(-1)).toBeLessThanOrEqual(completedMs);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    stages.slice(1).forEach((stage, index) => { sample[stage] = times[index + 1]! - times[index]!; });
    sample.total = times.at(-1)! - times[0]!;
    const reads = profile.filter(row => row.stage === 'configRead' && row.at >= times[0]! && row.at <= times.at(-1)!);
    sample.configRead = reads.reduce((sum, row) => sum + row.duration, 0);
    sample.configReads = reads.length;
    if (i) samples.push(sample);
    const attemptId: string = rows.find(row => row.stage === 'stdinWritten').attemptId;
    const proxyPid = Number(proxyForAttempt.get(attemptId)?.pid);
    expect(proxyPid).toBeGreaterThan(0);
    nativeProxy ??= proxyPid;
    expect(proxyPid).toBe(nativeProxy);
    const terminal = db.prepare("SELECT value_json->>'$.terminalSourceId' AS source FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(attemptId);
    expect(terminal?.source).toBeTruthy();
    evidence.push({ worldId: world.worldId, messageId, correlationId, commandId: command.commandId, attemptId,
      receipt, startedMs, completedMs, receivedMs: times[0]!, stdinWrittenMs: times.at(-1)!, segments: sample, vendorEnqueuedMs: null });
    if (i === hotCount) {
      expect(await client.command(command)).toEqual(receipt);
      expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='budget.permitUse'").get()!.n).toBe(hotCount + 1);
      const seq = db.prepare('SELECT commit_sequence AS n FROM events WHERE event_id=?');
      const sent = seq.get(JSON.stringify(['conversation.sent', messageId]))!.n;
      const reserved = seq.get(JSON.stringify(['budget.reserved', 'round/' + attemptId]))!.n;
      const dispatched = seq.get(JSON.stringify(['round.dispatch', attemptId]))!.n;
      expect(Number(sent)).toBeLessThan(Number(reserved));
      expect(Number(reserved)).toBeLessThanOrEqual(Number(dispatched));
    }
  }
  console.info('I14 starts', JSON.stringify(evidence.slice(1).map(row => row.receivedMs)));
  console.info('I14 delivery', JSON.stringify(samples));
  const processes = { vendor: pid!, proxy: nativeProxy!, vendorParent: proxy!, hosts: lines(join(root, 'fixture-processes.jsonl')).map(row => Number(row.pid)) };
  console.info('I14 processes', JSON.stringify(processes));
  return { warmup: evidence[0]!, hot: evidence.slice(1), processes };
}

export async function idleDeliveries(client: Client, world: WorldAddress, workspace: WorkspaceRef, db: DatabaseSync, root: string, waitFor?: ProgressWait) {
  await measureDeliveries(client, world, workspace, db, root, 20, waitFor);
}
