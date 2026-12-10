import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { BroadcastChannel, MessageChannel } from 'node:worker_threads';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { TreeControlEvidence } from '@rawdesk/contracts/intervention';
import { socketDirectory } from '@rawdesk/device-transport/local';
import { worldThreadClient } from '@rawdesk/sqlite-store/world-db';
import { expect, it } from 'vitest';
import { deliveryStore } from '../../../src/execution/broker.js';
import { ingestInterventionReport, interruptHandler, recordTreeControl } from '../../../src/execution/intervene.js';
import { roundControls, type LiveControl } from '../../../src/execution/round-control.js';
import { workCommands } from '../../../src/execution/work-commands.js';
import { worldCommit, serveWriterCommands, type WorldCommand } from '../../../src/runtime/writer-commands.js';
import { ceo, world, fixture, global, host, office, owner } from '../task-4/fixture.js';

// Stage-2 shipped on macOS. The writer fixture listens on a Unix-domain dispatch socket.
it.runIf(process.platform === 'darwin')('commits a live interrupt and its returning supervisor receipt through the same world writer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'brake-'));
  const endpoint = { instanceId: basename(root), instanceRoot: root };
  const options = { endpoint, launch: 'link', instance: host, previous: [], presets: '', buildId: 'b',
    build: { buildId: 'b', artifactDigest: 'b'.repeat(64) } };
  const f = fixture();
  const { port1, port2 } = new MessageChannel();
  const client = worldThreadClient<{ command: WireCommandEnvelope; caller: typeof owner }, any>(port1);
  const committed = new BroadcastChannel(root);
  const commit = worldCommit(f.writer, world, owner);
  const state = { closing: false, active: true, relinquished: false };
  const liveControls = new Map<string, LiveControl>();
  const server = createServer();
  try {
    f.post(global, 'open', office);
    const { round, frame } = f.open(ceo, global, office);
    f.accept(frame);
    const { header, tree } = frame;
    const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
    const link = { local: host, peer: host, ...header };
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link, tree, { kind: 'driver.cancelReady', target,
      header: { ...header, requestId: 'ready' }, evidenceRef: 'ready' }));
    const schedule = () => {};
    liveControls.set(ceo.roleId, roundControls({ options, db: f.db, commit, state, committed, liveControls, schedule })(round, tree, link));
    const work = workCommands({ options, world, db: f.db, writer: f.writer, liveControls, committed, commit,
      artifactStore: deliveryStore(options, world.worldId, () => Promise.reject()), schedule, decisionsChanged() {},
      mutations: new Map([['occupancy.interrupt', interruptHandler]]) });
    const commands = new Map<string, WorldCommand>(work.handlers);
    commands.set('runtime.writerControl', command => commit('execution.treeControlReceipt', tx =>
      recordTreeControl(tx, command.params.value as TreeControlEvidence)));
    serveWriterCommands(commands, () => undefined, { state, db: f.db, committed, pending: work.pending,
      sockets: new Set(), collection: { async close() {} }, walMaintenance: { async close() {} } }, port2);
    const request = (method: string, params: Record<string, unknown>) => client.request({ caller: owner,
      command: { method, params, target: ceo, protocolMajor: 1, commandId: 'stop' } });
    server.on('connection', socket => createInterface({ input: socket }).once('line', async line => {
      try {
        const req = JSON.parse(line).treeControl;
        const evidence: TreeControlEvidence = { receipt: { kind: 'tree.controlReceipt', header: { ...header, requestId: req.requestId },
          round: req.round, tree: req.tree, outcome: 'osAcknowledged', persisted: false }, controlMs: 1, awaitingVendor: { round, positions: [] } };
        const start = performance.now();
        await request('runtime.writerControl', { action: 'treeControlReceipt', value: evidence });
        socket.end(JSON.stringify({ value: { ...evidence, commitMs: performance.now() - start } }) + '\n');
      } catch (error) { socket.destroy(); }
    }));
    mkdirSync(socketDirectory(endpoint), { recursive: true });
    server.listen(join(socketDirectory(endpoint), 'dispatch-link.sock'));
    await once(server, 'listening');
    const receipt = await request('occupancy.interrupt', { round });
    expect(receipt.result.treeControl.receipt).toMatchObject({ persisted: true, outcome: 'osAcknowledged', round });
    expect(receipt.result.treeControl.commitMs).toBeGreaterThan(0);
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.interrupt', id: round.attemptId })?.value)).toEqual(receipt.result);
    await client.close();
  } finally {
    server.close(); port1.close(); port2.close(); committed.close();
    if (f.db.isOpen) f.db.close();
    rmSync(socketDirectory(endpoint), { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
});
