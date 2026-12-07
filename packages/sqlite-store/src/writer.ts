import type { DatabaseSync } from 'node:sqlite';
import { workerData, type Worker } from 'node:worker_threads';
import type { WorldAddress, Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { execute, RowVersionConflict, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type {
  AuthenticatedCaller, CheckWriteAuthority, CommandKey, StoredReceipt, TransactionPort, WriteTransaction,
} from '@rawdesk/command-runtime/ports';
import {
  openWorldDatabase, serveWorldThread, startWorldThread, watermark, type WorldDatabase,
} from './world-db.js';

function keyValues(key: CommandKey) {
  return [key.worldId, key.sourceDeviceId, key.principal, key.subjectId, key.sourceGeneration, key.commandId];
}

export function worldTransactions(
  db: DatabaseSync, world: WorldAddress, checkWriteAuthority: CheckWriteAuthority = () => {},
): TransactionPort {
  const read = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const receipt = db.prepare(`SELECT request_digest, receipt_json FROM command_receipts
    WHERE world_id=? AND source_device_id=? AND principal=? AND subject_id=? AND source_generation=? AND command_id=?`);
  const putRow = db.prepare(`INSERT INTO current_rows (domain, id, version, value_json, commit_sequence)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(domain, id) DO UPDATE SET version=excluded.version,
    value_json=excluded.value_json, commit_sequence=excluded.commit_sequence`);
  const putEvent = db.prepare('INSERT INTO events(event_id, commit_sequence, event_json) VALUES (?, ?, ?)');
  const putAction = db.prepare(`INSERT INTO outbox(action_id, command_id, kind, payload_json, commit_sequence)
    VALUES (?, ?, ?, ?, ?)`);
  const putReceipt = db.prepare(`INSERT INTO command_receipts(world_id, source_device_id, principal, subject_id,
    source_generation, command_id, request_digest, request_json, caller_json, receipt_json, commit_sequence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const advance = db.prepare('UPDATE world_state SET commit_sequence=? WHERE singleton=1');

  return {
    commit<Result extends Record<string, unknown>>(
      command: WireCommandEnvelope, caller: AuthenticatedCaller, run: (tx: WriteTransaction) => Receipt<Result>,
    ): Receipt<Result> {
      db.exec('BEGIN IMMEDIATE');
      try {
        const commitSequence = watermark(db) + 1;
        let changed = false;
        const tx: WriteTransaction = {
          world, commitSequence,
          readRow(ref) {
            const row = read.get(ref.domain, ref.id);
            return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
          },
          roleRelationNodes(roleId) {
            return db.prepare(`SELECT id FROM current_rows n WHERE domain='organization.business'
              AND EXISTS (SELECT 1 FROM json_each(n.value_json, '$.organization.values.relations') e
                WHERE (e.value ->> '$.from.kind', e.value ->> '$.from.id')=('role',?)
                   OR (e.value ->> '$.to.kind', e.value ->> '$.to.id')=('role',?))`).all(roleId, roleId).map(r => String(r.id));
          },
          relationRoles(relationId) {
            const rows = db.prepare(`SELECT e.value AS edge FROM current_rows n, json_each(n.value_json, '$.organization.values.relations') e
              WHERE domain IN ('organization.world','organization.business','organization.role') AND e.value->>'$.relationId'=?`).all(relationId);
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
          findReceipt(key) {
            const row = receipt.get(...keyValues(key));
            return row && { requestDigest: String(row.request_digest), receipt: JSON.parse(String(row.receipt_json)) };
          },
          apply(changes) {
            db.exec('SAVEPOINT domain_changes');
            try {
              for (const { ref, expectedVersion, next } of changes.rows ?? []) {
                if (expectedVersion !== undefined && (tx.readRow(ref)?.version ?? 0) !== expectedVersion) {
                  throw new RowVersionConflict(`${ref.domain}/${ref.id}`);
                }
                putRow.run(ref.domain, ref.id, next.version, JSON.stringify(next.value), commitSequence);
              }
              for (const event of changes.events ?? []) {
                putEvent.run(event.eventId, commitSequence, JSON.stringify({ ...event, commitSequence }));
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
            putReceipt.run(...keyValues(key), record.requestDigest, JSON.stringify(command), JSON.stringify(caller),
              JSON.stringify(record.receipt), commitSequence);
            changed = true;
          },
        };

        checkWriteAuthority(tx, command, caller);
        const target = command.target;
        const holderTarget = target.worldId === undefined && target.roleId === undefined &&
          (command.method === 'workspaces.write' || command.method === 'workspaces.transfer');
        if ((!holderTarget && (target.deviceId !== world.deviceId || target.instanceId !== world.instanceId)) ||
            (target.worldId !== undefined && target.worldId !== world.worldId)) {
          db.exec('ROLLBACK');
          return { commandId: command.commandId, status: 'failed', error: {
            code: 'INSTANCE_MISMATCH', correlationId: command.commandId, location: 'target', retry: 'correctInput',
          } };
        }
        const result = run(tx);
        if (changed) {
          advance.run(commitSequence);
          db.exec('COMMIT');
        } else {
          db.exec('ROLLBACK');
        }
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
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
