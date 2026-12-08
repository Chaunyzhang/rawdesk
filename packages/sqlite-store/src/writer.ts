import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { workerData, type Worker } from 'node:worker_threads';
import type {
  ActivityEvent, BlindReplyView, Message, Receipt, WireCommandEnvelope, WorldAddress,
} from '@rawdesk/contracts/base';
import { execute, RowVersionConflict, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type {
  AuthenticatedCaller, CheckWriteAuthority, CommandKey, MemorySourceContext, RowRef, StoredReceipt,
  TransactionPort, VersionedRow, WriteTransaction,
} from '@rawdesk/command-runtime/ports';
import { memoryStatements, type MemoryStageEvent, type PendingCategory, type ReconcileMemoryEntry } from './memory-publication-statements.js';
import { applyPendingMemoryReconciliation, publishStagedMemory } from './memory-publication.js';
import { openWorldDatabase, serveWorldThread, startWorldThread, watermark, type WorldDatabase } from './world-db.js';

export type { MemoryStageEvent, PendingCategory, ReconcileMemoryEntry };
export { applyPendingMemoryReconciliation };

export interface WriterTxSample {
  op: string;
  committed: boolean;
  commitSequence: number | null;
  timingSource: string;
  beginImmediateAtMs: number;
  lockAcquiredAtMs: number;
  commitCalledAtMs: number;
  commitReturnedAtMs: number;
}

export interface WriterOptions {
  now?: () => number;
  onMemoryStage?: (event: MemoryStageEvent) => void;
  onTransactionTiming?: (sample: WriterTxSample) => void;
}

function keyValues(key: CommandKey) {
  return [key.worldId, key.sourceDeviceId, key.principal, key.subjectId, key.sourceGeneration, key.commandId];
}

function monotonicNow(min = 0): number {
  const t = performance.now();
  return t < min ? min : t;
}

/**
 * Strips mail, blind-reply, and inbox-reply message bodies before saving `command_receipts.request_json`.
 * Callers compute `request_digest` over the unredacted canonical request before calling `saveReceipt`.
 */
export function redactCommandForReceipt(command: WireCommandEnvelope): WireCommandEnvelope {
  const params = command.params;
  if (!params || typeof params !== 'object') return command;
  switch (command.method) {
    case 'conversation.send': {
      if (params.kind === 'blindReply') {
        return {
          ...command,
          params: {
            kind: 'blindReply',
            conversationId: params.conversationId,
            replyId: params.replyId,
          },
        };
      }
      if ('message' in params && params.message && typeof params.message === 'object') {
        const { body: _body, ...msgRest } = params.message as Record<string, unknown>;
        return { ...command, params: { ...params, message: msgRest } };
      }
      if ('body' in params) {
        const { body: _body, ...rest } = params as Record<string, unknown>;
        return { ...command, params: rest };
      }
      return command;
    }
    case 'assignments.dispatch': {
      if ('dispatch' in params && params.dispatch && typeof params.dispatch === 'object') {
        const { body: _body, ...dispatchRest } = params.dispatch as Record<string, unknown>;
        return { ...command, params: { ...params, dispatch: dispatchRest } };
      }
      if ('body' in params) {
        const { body: _body, ...rest } = params as Record<string, unknown>;
        return { ...command, params: rest };
      }
      return command;
    }
    case 'assignments.deliver': {
      if ('delivery' in params && params.delivery && typeof params.delivery === 'object') {
        const { body: _body, ...deliveryRest } = params.delivery as Record<string, unknown>;
        return { ...command, params: { ...params, delivery: deliveryRest } };
      }
      if ('body' in params) {
        const { body: _body, ...rest } = params as Record<string, unknown>;
        return { ...command, params: rest };
      }
      return command;
    }
    case 'assignments.returnForRework':
    case 'inbox.ask':
    case 'inbox.requestMaterial':
    case 'inbox.reply': {
      const next = { ...params } as Record<string, unknown>;
      let mutated = false;
      if ('body' in next) {
        delete next.body;
        mutated = true;
      }
      if (command.method === 'inbox.requestMaterial' && Array.isArray(next.materials)) {
        next.materials = next.materials.map((item) => {
          if (!item || typeof item !== 'object') return item;
          const copy = { ...(item as Record<string, unknown>) };
          delete copy.content;
          delete copy.body;
          return copy;
        });
        mutated = true;
      }
      return mutated ? { ...command, params: next } : command;
    }
    case 'devices.receiveMail': {
      if ('content' in params && params.content && typeof params.content === 'object') {
        const content = params.content as Record<string, unknown>;
        if (content.message && typeof content.message === 'object') {
          const { body: _body, ...msgRest } = content.message as Record<string, unknown>;
          return { ...command, params: { ...params, content: { ...content, message: msgRest } } };
        }
      }
      return command;
    }
    default:
      return command;
  }
}

function lazy(db: DatabaseSync, sql: string): () => StatementSync {
  let compiled: StatementSync | undefined;
  return () => (compiled ??= db.prepare(sql));
}

export function createTransactionEngine(
  db: DatabaseSync,
  world: WorldAddress,
  checkWriteAuthority: CheckWriteAuthority = () => {},
  options: WriterOptions = {},
) {
  const stmts = memoryStatements(db);
  const read = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const receipt = db.prepare(`SELECT request_digest, receipt_json FROM command_receipts
    WHERE world_id=? AND source_device_id=? AND principal=? AND subject_id=? AND source_generation=? AND command_id=?`);
  const putRow = stmts.putRow;
  const putEvent = db.prepare('INSERT INTO events(event_id, commit_sequence, event_json) VALUES (?, ?, ?)');
  const putAction = db.prepare(`INSERT INTO outbox(action_id, command_id, kind, payload_json, commit_sequence)
    VALUES (?, ?, ?, ?, ?)`);
  const putReceipt = db.prepare(`INSERT INTO command_receipts(world_id, source_device_id, principal, subject_id,
    source_generation, command_id, request_digest, request_json, caller_json, receipt_json, commit_sequence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const advance = db.prepare('UPDATE world_state SET commit_sequence=? WHERE singleton=1');

  const roleNodes = lazy(db, `SELECT id FROM current_rows n WHERE domain='organization.business'
    AND EXISTS (SELECT 1 FROM json_each(n.value_json, '$.organization.values.relations') e
      WHERE (e.value ->> '$.from.kind', e.value ->> '$.from.id')=('role',?)
         OR (e.value ->> '$.to.kind', e.value ->> '$.to.id')=('role',?))`);
  const edgeRoles = lazy(db, `SELECT e.value AS edge FROM current_rows n, json_each(n.value_json, '$.organization.values.relations') e
    WHERE domain IN ('organization.world','organization.business','organization.role') AND e.value->>'$.relationId'=?`);

  function runInActiveTransaction<Result extends Record<string, unknown>>(
    command: WireCommandEnvelope,
    caller: AuthenticatedCaller,
    commitSequence: number,
    run: (tx: WriteTransaction) => Receipt<Result>,
  ): { result: Receipt<Result>; changed: boolean } {
    let changed = false;
    const stagedRows = new Map<string, { ref: RowRef; next: VersionedRow }>();
    const stagedEvents: Omit<ActivityEvent, 'commitSequence'>[] = [];
    const stagedBlindReplies = new Map<string, BlindReplyView>();
    const ownerItemExistedBefore = new Map<string, boolean>();
    const sourceHints = new Map<string, MemorySourceContext>();

    const rowKey = (domain: string, id: string) => JSON.stringify([domain, id]);
    const readEffective = (ref: RowRef): VersionedRow | undefined => {
      const staged = stagedRows.get(rowKey(ref.domain, ref.id));
      if (staged) return staged.next;
      const row = read.get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    };
    const readCommitted = (ref: RowRef): VersionedRow | undefined => {
      const row = read.get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    };

    const tx: WriteTransaction = {
      world,
      commitSequence,
      readRow: readCommitted,
      roleRelationNodes(roleId) {
        return roleNodes().all(roleId, roleId).map(r => String(r.id));
      },
      relationRoles(relationId) {
        const rows = edgeRoles().all(relationId);
        const roles = new Set<string>();
        for (const row of rows) {
          const { from, to } = JSON.parse(String(row.edge));
          for (const endpoint of [from, to]) if (endpoint.kind === 'role') roles.add(endpoint.id);
        }
        const stored = tx.readRow({ domain: 'organization.relation', id: relationId })?.value as
          { from?: { kind?: string; id?: string }; to?: { kind?: string; id?: string } } | undefined;
        if (stored) {
          for (const endpoint of [stored.from, stored.to]) {
            if (endpoint?.kind === 'role' && typeof endpoint.id === 'string') roles.add(endpoint.id);
          }
        }
        return [...roles];
      },
      pendingBlindReply(conversationId, replyId) {
        return stmts.hasBlindPending().get(conversationId, replyId) !== undefined;
      },
      findMessageIdentity(messageId) {
        const live = readEffective({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
        if (live) return { worldId: live.sender.worldId, commandId: live.commandId };
        const mapped = stmts.findMappedMessage().get(messageId) as { world_id?: unknown; command_id?: unknown } | undefined;
        if (mapped) return { worldId: String(mapped.world_id), commandId: String(mapped.command_id) };
        const pending = stmts.findPendingMessage().get(messageId) as { world_id?: unknown; payload_json?: unknown } | undefined;
        if (pending && typeof pending.payload_json === 'string') {
          try {
            const payload = JSON.parse(pending.payload_json) as { commandId?: unknown };
            if (typeof payload.commandId === 'string') return { worldId: String(pending.world_id), commandId: payload.commandId };
          } catch { /* ignore malformed payload */ }
        }
        return undefined;
      },
      noteMemoryContext(sourceId, context) {
        const prev = sourceHints.get(sourceId);
        sourceHints.set(sourceId, { ...prev, ...context });
      },
      findReceipt(key) {
        const row = receipt.get(...keyValues(key));
        return row && { requestDigest: String(row.request_digest), receipt: JSON.parse(String(row.receipt_json)) };
      },
      apply(changes) {
        db.exec('SAVEPOINT domain_changes');
        try {
          for (const { ref, expectedVersion, next } of changes.rows ?? []) {
            if (ref.domain === 'conversations.blindReply') {
              const value = next.value as unknown as BlindReplyView;
              const blindKey = JSON.stringify([value.conversationId, value.replyId]);
              if (expectedVersion !== undefined) {
                const taken = stagedBlindReplies.has(blindKey) ||
                  stmts.hasBlindCommitted().get(value.conversationId, value.replyId) !== undefined ||
                  stmts.hasBlindPending().get(value.conversationId, value.replyId) !== undefined;
                if ((taken ? 1 : 0) !== expectedVersion) {
                  throw new RowVersionConflict(`${ref.domain}/${blindKey}`);
                }
              }
              stagedBlindReplies.set(blindKey, JSON.parse(JSON.stringify(value)));
              continue;
            }
            if (expectedVersion !== undefined) {
              const cur = tx.readRow(ref)?.version ?? 0;
              if (cur !== expectedVersion) {
                throw new RowVersionConflict(`${ref.domain}/${ref.id}`);
              }
              if (ref.domain === 'conversations.message' && expectedVersion === 0) {
                const used = stmts.findMappedMessage().get(ref.id) || stmts.findPendingMessage().get(ref.id);
                if (used) throw new RowVersionConflict(`${ref.domain}/${ref.id}`);
              }
            }
            if (ref.domain === 'owner-inbox.item' && !ownerItemExistedBefore.has(ref.id)) {
              ownerItemExistedBefore.set(ref.id, read.get('owner-inbox.item', ref.id) !== undefined);
            }
            const storedNext = JSON.parse(JSON.stringify(next.value)) as Record<string, unknown>;
            putRow.run(ref.domain, ref.id, next.version, JSON.stringify(storedNext), commitSequence);
            stagedRows.set(rowKey(ref.domain, ref.id), { ref, next: { version: next.version, value: storedNext } });
          }
          for (const event of changes.events ?? []) {
            putEvent.run(event.eventId, commitSequence, JSON.stringify({ ...event, commitSequence }));
            stagedEvents.push(event);
          }
          for (const action of changes.outbox ?? []) {
            putAction.run(action.actionId, action.commandId, action.kind, JSON.stringify(action.payload), commitSequence);
          }
          db.exec('RELEASE domain_changes');
          changed = true;
        } catch (error) {
          // A conditional write may fail after earlier changes in the same decision.
          if (db.isTransaction) db.exec('ROLLBACK TO domain_changes; RELEASE domain_changes');
          throw error;
        }
      },
      saveReceipt(key, record: StoredReceipt) {
        const storedCommand = redactCommandForReceipt(command);
        putReceipt.run(
          ...keyValues(key), record.requestDigest, JSON.stringify(storedCommand),
          JSON.stringify(caller), JSON.stringify(record.receipt), commitSequence,
        );
        changed = true;
      },
    };

    checkWriteAuthority(tx, command, caller);
    const target = command.target;
    const holderTarget = target.worldId === undefined && target.roleId === undefined &&
      (command.method === 'workspaces.write' || command.method === 'workspaces.transfer');
    if ((!holderTarget && (target.deviceId !== world.deviceId || target.instanceId !== world.instanceId)) ||
        (target.worldId !== undefined && target.worldId !== world.worldId)) {
      return {
        result: {
          commandId: command.commandId,
          status: 'failed',
          error: { code: 'INSTANCE_MISMATCH', correlationId: command.commandId, location: 'target', retry: 'correctInput' },
        } as Receipt<Result>,
        changed: false,
      };
    }

    const result = run(tx);
    if (!changed) return { result, changed: false };

    const nowMs = (options.now ?? Date.now)();
    publishStagedMemory({
      db,
      world,
      commitSequence,
      nowMs,
      caller,
      command,
      stagedRows,
      stagedEvents,
      stagedBlindReplies,
      ownerItemExistedBefore,
      sourceHints,
      readEffective,
      onMemoryStage: options.onMemoryStage,
    });
    return { result, changed: true };
  }

  return { runInActiveTransaction, advance };
}

export function worldTransactions(
  db: DatabaseSync,
  world: WorldAddress,
  checkWriteAuthority: CheckWriteAuthority = () => {},
  options: WriterOptions = {},
): TransactionPort {
  const engine = createTransactionEngine(db, world, checkWriteAuthority, options);
  return {
    commit<Result extends Record<string, unknown>>(
      command: WireCommandEnvelope,
      caller: AuthenticatedCaller,
      run: (tx: WriteTransaction) => Receipt<Result>,
    ): Receipt<Result> {
      const beginImmediateAtMs = monotonicNow();
      db.exec('BEGIN IMMEDIATE');
      const lockAcquiredAtMs = monotonicNow(beginImmediateAtMs);
      let committed = false;
      let commitSequence: number | null = null;
      let commitCalledAtMs = lockAcquiredAtMs;
      let commitReturnedAtMs = lockAcquiredAtMs;
      try {
        const seq = watermark(db) + 1;
        const outcome = engine.runInActiveTransaction(command, caller, seq, run);
        if (outcome.changed) {
          engine.advance.run(seq);
          commitCalledAtMs = monotonicNow(lockAcquiredAtMs);
          db.exec('COMMIT');
          commitReturnedAtMs = monotonicNow(commitCalledAtMs);
          committed = true;
          commitSequence = seq;
        } else {
          commitCalledAtMs = monotonicNow(lockAcquiredAtMs);
          db.exec('ROLLBACK');
          commitReturnedAtMs = monotonicNow(commitCalledAtMs);
        }
        return outcome.result;
      } catch (error) {
        if (db.isTransaction) {
          commitCalledAtMs = monotonicNow(lockAcquiredAtMs);
          db.exec('ROLLBACK');
          commitReturnedAtMs = monotonicNow(commitCalledAtMs);
        }
        throw error;
      } finally {
        options.onTransactionTiming?.({
          op: command.method,
          committed,
          commitSequence,
          timingSource: 'engine-writer-4ts',
          beginImmediateAtMs,
          lockAcquiredAtMs,
          commitCalledAtMs,
          commitReturnedAtMs,
        });
      }
    },
  };
}

/**
 * Batch transaction port sharing the exact memory publication, ordinal, redaction, and
 * schema logic of `worldTransactions` for benchmark/seeding harnesses.
 */
export function batchWorldTransactions(
  db: DatabaseSync,
  world: WorldAddress,
  checkWriteAuthority: CheckWriteAuthority = () => {},
  options: WriterOptions = {},
): TransactionPort & { flush(): void; watermark(): number } {
  const engine = createTransactionEngine(db, world, checkWriteAuthority, options);
  let seq = watermark(db);
  let inBatch = false;
  let dirty = false;

  function beginBatch() {
    if (!inBatch) {
      db.exec('BEGIN IMMEDIATE');
      inBatch = true;
    }
  }

  function flushBatch() {
    if (inBatch) {
      if (dirty) engine.advance.run(seq);
      db.exec('COMMIT');
      inBatch = false;
      dirty = false;
    }
  }

  return {
    commit<Result extends Record<string, unknown>>(
      command: WireCommandEnvelope,
      caller: AuthenticatedCaller,
      run: (tx: WriteTransaction) => Receipt<Result>,
    ): Receipt<Result> {
      beginBatch();
      const nextSeq = seq + 1;
      db.exec('SAVEPOINT cmd_tx');
      try {
        const outcome = engine.runInActiveTransaction(command, caller, nextSeq, run);
        if (outcome.changed) {
          seq = nextSeq;
          dirty = true;
          db.exec('RELEASE cmd_tx');
        } else {
          db.exec('ROLLBACK TO cmd_tx; RELEASE cmd_tx');
        }
        return outcome.result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK TO cmd_tx; RELEASE cmd_tx');
        throw error;
      }
    },
    flush: flushBatch,
    watermark: () => seq,
  };
}

interface WriteRequest { command: WireCommandEnvelope; caller: AuthenticatedCaller }

// The engine's trusted worker entry statically imports the domain and authority implementations.
export function startWorldWriter<Options extends WorldDatabase = WorldDatabase>(options: Options, workerEntry: URL,
  takePreloaded?: (data: Options) => Worker | undefined) {
  return startWorldThread<WriteRequest, Receipt, Options>(workerEntry, options, takePreloaded);
}

export function serveWorldWriter(
  handlerFor: (method: string) => CommandHandler, checkWriteAuthority?: CheckWriteAuthority,
): void {
  const options: WorldDatabase = workerData;
  const db = openWorldDatabase(options);
  const transactions = worldTransactions(db, options.world, checkWriteAuthority);
  serveWorldThread<WriteRequest, Receipt>(({ command, caller }) =>
    execute(transactions, command, caller, handlerFor(command.method)), () => db.close());
}
