import { channel } from 'node:diagnostics_channel';
import { deliveryTiming } from '@rawdesk/diagnostics/delivery-timing';
import { markCommand } from '@rawdesk/diagnostics/control-timing';
import { diagnosticsFor } from '@rawdesk/diagnostics/log';
import { startMetrics } from '@rawdesk/diagnostics/metrics';
import type { WalReadings } from '@rawdesk/sqlite-store/wal-maintenance';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Socket } from 'node:net';
import { BroadcastChannel, type MessagePort } from 'node:worker_threads';
import { isDeepStrictEqual } from 'node:util';
import { publishInboxChanges } from '@rawdesk/command-runtime/inbox-commands';
import type { RegisteredOwnerControl } from '@rawdesk/command-runtime/owner-authorize';
import type { AuthenticatedCaller, WriteTransaction, TransactionPort } from '@rawdesk/command-runtime/ports';
import type { WorldAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { engineAt, localFailure } from '@rawdesk/device-transport/local';
import { serveWorldThread, watermark, type WorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { startWalMaintenance } from '@rawdesk/sqlite-store/wal-maintenance';
import { failure } from '../execution/broker.js';
import { writerGauges } from './writer-metrics.js';
import { startCollection } from './final-collection.js';
import type { FinalReaders } from './final-reader.js';
import { onWorldCommit } from '@rawdesk/sqlite-store/writer';
import { committedAreas, changeChannel } from './world-changes.js';
import { bindWorldWriter, privateMethod, runtimeKey, type Start } from './writer-config.js';
import { setAuditRoot } from '@rawdesk/diagnostics/audit';

export type WorldCommand = (command: WireCommandEnvelope, caller: AuthenticatedCaller, registered?: RegisteredOwnerControl) => unknown;
export type WriterAction = (value: any) => unknown;
export type Commit = <T>(method: string, run: (tx: WriteTransaction) => T, caller?: AuthenticatedCaller) => T;
export interface WriterState {
  active: boolean;
  relinquished: boolean;
  closing: boolean;
}

export function worldCommit(writer: TransactionPort, world: WorldAddress, actor: AuthenticatedCaller): Commit {
  return function commit<T>(method: string, run: (tx: WriteTransaction) => T, caller = actor): T {
    const cmd = { protocolMajor: 1, commandId: randomUUID(), method, target: world, params: {} };
    let result!: T;
    const receipt = writer.commit(cmd, caller, tx => {
      result = run(tx);
      return { status: 'applied', commandId: cmd.commandId, commitSequence: tx.commitSequence, result: {} };
    });
    if ('error' in receipt) throw receipt.error;
    return result;
  };
}

export function writerControl(identity: WriterIdentity, db: DatabaseSync, actions: ReadonlyMap<string, WriterAction>): WorldCommand {
  return async command => {
    const { key, writer: target, action, value } = command.params as { key: string; writer: WriterIdentity; action: string; value: unknown };
    if (!runtimeKey || key !== runtimeKey || !isDeepStrictEqual(identity, target)) throw localFailure('ACCESS_DENIED');
    const handle = actions.get(action);
    if (!handle) throw localFailure('INVALID_ARGUMENT');
    const reply = handle(value);
    const result = reply instanceof Promise ? await reply : reply;
    return { status: 'applied', commandId: command.commandId, commitSequence: watermark(db), result };
  };
}

export function serveWriterCommands(commands: ReadonlyMap<string, WorldCommand>,
  ownerFor: (caller: AuthenticatedCaller) => RegisteredOwnerControl | undefined,
  lifetime: { close?(): void; state: WriterState; sockets: Set<Socket>; pending: ReadonlyMap<string, Promise<unknown>>;
    collection: { close(): Promise<void> }; committed: BroadcastChannel; db: DatabaseSync; instanceRoot?: string; samplePort?: MessagePort;
    walMaintenance: { close(): Promise<void>; readings?(): WalReadings | undefined } }, port?: MessagePort) {
  const settings = channel('rawdesk.writer-settings');
  // The writer thread samples its own database: WAL, free pages, allocated bytes and commit latency.
  const diagnostics = lifetime.instanceRoot ? diagnosticsFor(lifetime.instanceRoot) : undefined;
  if (lifetime.instanceRoot) setAuditRoot(lifetime.instanceRoot);
  const metrics = diagnostics && startMetrics(diagnostics, {
    process: false,
    ...(lifetime.samplePort && { samplePort: lifetime.samplePort }),
    gauges: {
      wal: () => lifetime.walMaintenance.readings?.() as Record<string, number> | undefined,
      ...writerGauges(lifetime.db, () => lifetime.state.closing),
    },
  });
  if (settings.hasSubscribers) {
    const pragma = (key: string) => lifetime.db.prepare('PRAGMA ' + key).get()?.[key];
    settings.publish({ journalMode: pragma('journal_mode'), synchronous: pragma('synchronous'), fullfsync: pragma('fullfsync') });
  }
  serveWorldThread<{ command: WireCommandEnvelope; caller: AuthenticatedCaller }, unknown>(async ({ command, caller }) => {
    try {
      const handle = commands.get(command.method);
      if (!handle) throw localFailure('INVALID_ARGUMENT', command.commandId);
      markCommand(command, 'startedMs');
      const started = performance.now();
      const signed = ['owner.challenge', 'owner.applySettings', 'devices.pair', 'devices.unpair', 'privacy.setGrant', 'budget.setLimit',
        'approvals.approve', 'approvals.reject', 'approvals.setRules'];
      const receipt = await handle(command, caller, signed.includes(command.method) ? ownerFor(caller) : undefined);
      diagnostics?.observe('commit:' + command.method, performance.now() - started,
        typeof receipt === 'object' && receipt !== null && 'error' in receipt);
      if (typeof receipt === 'object' && receipt !== null && 'commitSequence' in receipt) {
        markCommand(command, 'committedMs');
        if (command.method === 'conversation.send' && command.target.worldId && typeof command.params.messageId === 'string' && lifetime.instanceRoot)
          deliveryTiming(lifetime.instanceRoot)(command.target.worldId, [command.params.messageId], 'committed', undefined, undefined, command.commandId);
      }
      return receipt;
    } catch (error) { throw failure(error, command.commandId); }
  }, async () => {
    lifetime.state.closing = true;
    await metrics?.stop();
    lifetime.close?.();
    for (const socket of lifetime.sockets) socket.destroy();
    await Promise.allSettled(lifetime.pending.values());
    try { await lifetime.collection.close(); }
    finally {
      await lifetime.walMaintenance.close();
      lifetime.committed.close();
      lifetime.db.close();
    }
  // SQLite commits are synchronous on this worker. Public operations (including forwarded MCP)
  // may wait for supervisor RPCs whose durable receipts return over this same port.
  }, port, ({ command }) => command.method !== 'runtime.writerControl' || ['mcp', 'peerRpc', 'managedTool', 'peerManagedTool'].includes(String(command.params.action)));
}

// A supervisor registration is visible only after every incumbent or initial world has answered on its own writer.
export async function waitForWriters(options: Start) {
  const worlds = [...options.previous, ...(options.initial ?? []).map(world => ({ world, writerEpoch: 1 }))];
  for (const { world, writerEpoch } of worlds) {
    const writer = { world, writerEpoch, build: options.build, engineLaunchId: options.launch };
    const receipt = await engineAt(options.endpoint, options.launch).command({ method: privateMethod, protocolMajor: 1,
      commandId: randomUUID(), target: writer.world, params: { key: runtimeKey, writer, action: 'ready' } });
    if ('error' in receipt) throw receipt.error;
  }
}

// Runs only on the world's writer thread. All consumers observe the sequence after its transaction commits.
export function startWorldCommits(options: Start, world: WorldAddress, binding: WorldDatabase & { initializeEmpty?: boolean },
  readers: FinalReaders) {
  const changes = changeChannel(options.launch, world.worldId);
  changes.unref();
  const runtime = bindWorldWriter(options, world, binding, db => {
    onWorldCommit(db, change => changes.postMessage(committedAreas(change)));
  });
  const { db, identity, previous, candidate, state, bound } = runtime;
  const session = startCollection(readers, options, world, db, bound.transactions);
  const collection = {
    ...session,
    async close() { try { await session.close(); } finally { changes.close(); } },
  };
  if (state.active && !previous) collection.register(identity);
  if (state.active) collection.start();
  const committed = new BroadcastChannel(options.launch + '/' + world.worldId);
  const walMaintenance = startWalMaintenance(binding.path, { testSkipFullfsync: binding.testSkipFullfsync });
  const inboxRows = db.prepare("SELECT 1 FROM current_rows WHERE domain='owner-inbox.item' AND commit_sequence=? LIMIT 1");
  const publish = (sequence: number) => committed.postMessage(sequence);
  const writer = publishInboxChanges(collection.writer, sequence => !!inboxRows.get(sequence), publish);
  const recoverOnOpen = !previous && !candidate && !options.initial?.some(c => c.worldId === world.worldId);
  return { db, identity, state, bound, cut: runtime.cut, collection, committed, writer, publish, recoverOnOpen, walMaintenance };
}
