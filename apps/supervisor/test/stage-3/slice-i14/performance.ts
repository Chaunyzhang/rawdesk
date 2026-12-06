import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CommandEnvelope, CompanyAddress, InstanceAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import type { engineAt } from '@rawdesk/device-transport/local';
import { expect, vi } from 'vitest';

type Client = ReturnType<typeof engineAt>;
const query = (client: Client, method: string, target: InstanceAddress) =>
  client.query({ protocolMajor: 1, commandId: randomUUID(), method, target, params: {} } as Parameters<Client['query']>[0]);
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s));

export async function firstCompanyPage(client: Client, company: CompanyAddress, root: string, started: number, written: number) {
  const role = { ...company, roleId: 'ceo' };
  const [roster, workers, inbox, chat, occupancy] = await Promise.all([
    query(client, 'organization.read', { deviceId: company.deviceId, instanceId: company.instanceId }), query(client, 'organization.listWorkers', company),
    query(client, 'inbox.list', company), query(client, 'conversation.read', role), query(client, 'occupancy.status', role),
  ]);
  const read = controlClockMs();
  expect(roster.companies[0].company).toEqual(company);
  expect([workers.workers, chat.messages]).toEqual([[], []]);
  expect(inbox.items).toContainEqual(expect.objectContaining({ kind: 'organization.changed' }));
  expect(occupancy.commitSequence).toBeGreaterThan(0);
  const profile = lines(join(root, 'profile.jsonl'));
  const stamp = (stage: string) => Number(profile.find(p => p.stage === stage)?.at);
  const load = (stage: string) => {
    const db = profile.find(p => p.stage === stage);
    return db.at - profile.find(p => p.stage === 'workerSpawn' && p.worker === db.thread).at;
  };
  console.info('I14 company', JSON.stringify({ write: written - started, firstReads: read - written, total: read - started,
    writerLoadAndOpen: load('writerDb'), readerLoadAndOpen: load('readerDb'), migrations: stamp('lastMigration') - stamp('writerDb'),
    writerAssembly: stamp('writerReady') - stamp('lastMigration'), presetAndReceipt: written - stamp('writerReady') }));
}

export async function idleDeliveries(client: Client, company: CompanyAddress, workspace: WorkspaceRef, db: DatabaseSync, root: string) {
  const role = { ...company, roleId: 'ceo' }, cfg = join(root, 'account');
  const completed = db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.terminalSourceId' IS NOT NULL");
  const samples: Record<string, number>[] = [];
  let pid: number | undefined, proxy: number | undefined;
  for (let i = 0; i <= 20; i++) {
    const messageId = randomUUID();
    const command: CommandEnvelope<'conversation.send'> = { protocolMajor: 1, method: 'conversation.send', commandId: randomUUID(), target: company,
      params: { scope: 'business', businessId: 'business', companyId: company.companyId, workspace, recipients: [role], mentions: [role],
        messageId, conversationId: 'timing', body: '计时样本' } };
    const receipt = await client.command(command);
    expect(receipt.status).toBe('received');
    const prompt = await vi.waitFor(() => {
      const prompts = lines(join(cfg, 'ceo.ndjson')).filter(row => row.prompt);
      expect(prompts).toHaveLength(i + 1);
      return prompts[i]!;
    }, { timeout: 6000, interval: 10 });
    pid ??= prompt.pid;
    proxy ??= prompt.proxy;
    expect([prompt.pid, prompt.proxy]).toEqual([pid, proxy]);
    writeFileSync(join(cfg, 'finish-' + prompt.prompt), '');
    await vi.waitFor(() => expect(completed.get()!.n).toBe(i + 1), { timeout: 4000, interval: 10 });
    const correlationId = createHash('sha256').update(JSON.stringify([company.companyId, messageId])).digest('hex');
    const rows = lines(join(root, 'logs', 'delivery-timing.jsonl')).filter(row => row.correlationId === correlationId);
    const stages = ['received', 'committed', 'openStarted', 'budgetReserved', 'dispatchCommitted', i ? 'sessionReused' : 'sessionIssued',
      'socketConnected', 'dispatched', 'hostReceived', 'driver.checkpoint', 'driver.commandCapabilities', 'credentials', 'consume', 'confirm', 'stdinWritten'];
    const sample: Record<string, number> = {};
    const times = stages.map(stage => {
      const match = rows.filter(row => row.stage === stage);
      expect(match, stage + ' for ' + messageId).toHaveLength(1);
      return Number(match[0].atMs);
    });
    expect(times).toEqual([...times].sort((a, b) => a - b));
    stages.slice(1).forEach((stage, index) => { sample[stage] = times[index + 1]! - times[index]!; });
    sample.total = times.at(-1)! - times[0]!;
    const reads = lines(join(root, 'profile.jsonl')).filter(row => row.stage === 'configRead' && row.at >= times[0]! && row.at <= times.at(-1)!);
    sample.configRead = reads.reduce((sum, row) => sum + row.duration, 0);
    sample.configReads = reads.length;
    if (i) samples.push(sample);
    if (i === 20) {
      expect(await client.command(command)).toEqual(receipt);
      expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='budget.permitUse'").get()!.n).toBe(21);
      const seq = db.prepare('SELECT commit_sequence AS n FROM events WHERE event_id=?');
      const attempt = rows.find(row => row.stage === 'stdinWritten').attemptId;
      const sent = seq.get(JSON.stringify(['conversation.sent', messageId]))!.n;
      const reserved = seq.get(JSON.stringify(['budget.reserved', 'round/' + attempt]))!.n;
      const dispatched = seq.get(JSON.stringify(['round.dispatch', attempt]))!.n;
      expect(Number(sent)).toBeLessThan(Number(reserved));
      expect(Number(reserved)).toBeLessThanOrEqual(Number(dispatched));
    }
  }
  console.info('I14 delivery', JSON.stringify(samples));
  console.info('I14 processes', JSON.stringify({ vendor: pid, proxy, hosts: lines(join(root, 'fixture-processes.jsonl')).map(row => row.pid) }));
}
