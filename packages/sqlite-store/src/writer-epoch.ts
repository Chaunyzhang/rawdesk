import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type { CommandError } from '@rawdesk/contracts/base';
import type { Activation, DatabaseCompatibility, ExecutionState, HandoffTicket, ProxyWatermark, VersionSelection,
  WriterIdentity } from '@rawdesk/contracts/update';
import { acquireWriter, activateWriter, currentWriter, recordPreparation, releaseWriter, startInstalledWriter, writerPhase,
  type HandoffRequest, type PreparedLaunch } from '@rawdesk/command-runtime/activation';
import type { AuthenticatedCaller, CheckWriteAuthority, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import { engineVersion } from '@rawdesk/command-runtime/update-ports';
import { emptyCompanySchema, openCompanyDatabase, verifyCompany, type CompanyDatabase } from './company-db.js';
import { companyTransactions } from './writer.js';

function vendorApproval(tx: TransactionReader, approvalId: unknown) {
  if (typeof approvalId !== 'string') return;
  const actionId = tx.readRow({ domain: 'approvals.approval', id: approvalId })?.value.actionId;
  if (typeof actionId !== 'string') return;
  const action = tx.readRow({ domain: 'approvals.action', id: actionId })?.value as ManagedAction | undefined;
  if (action?.binding.request.kind === 'vendor') return action.binding;
}

// Only the private host-to-writer handler can attest to the original callback.
const vendorTool = Symbol('original vendor tool');
type ToolBinding = Pick<ManagedAction['binding'], 'actionId' | 'request' | 'parameterDigest'>;
type ToolCaller = AuthenticatedCaller & { [vendorTool]?: { approvalId: string; binding: ToolBinding } };
export function managedToolCaller(caller: AuthenticatedCaller, approvalId: string, binding: ToolBinding): ToolCaller {
  return { ...caller, [vendorTool]: { approvalId, binding } };
}

const toolContinuation = new Set(['managedTool.prior', 'managedTool.intercept', 'managedTool.outcome', 'managedTool.result',
  'managedTool.status', 'managedTool.checkRelease', 'managedTool.closed', 'managedTool.vendorRule']);

const allowedDuringHandoff: CheckWriteAuthority = (tx, command, caller) => {
  const { method, params, commandId } = command;
  // These internal handlers ingest an authenticated original send, archive a
  // proxy segment, or reattach a consumed permit. None grants a new send.
  if (method === 'conversation.send' || method === 'execution.report' || method === 'execution.archive' ||
      method === 'execution.reattach') return;
  if (method === 'assignments.dispatch' && tx.findReceipt({ companyId: tx.company.companyId,
    sourceDeviceId: caller.source.deviceId, principal: caller.principal, subjectId: caller.subjectId,
    sourceGeneration: caller.sourceGeneration, commandId })) return; // execute checks the original digest
  if (method === 'owner.challenge' && (params.operation === 'approvals.approve' || params.operation === 'approvals.reject') &&
      vendorApproval(tx, params.targetId)) return;
  if ((method === 'approvals.approve' || method === 'approvals.reject' || method === 'approvals.consume') &&
      vendorApproval(tx, params.approvalId)) return; // Task-21 rechecks the live callback and one-time consumption
  const original = (caller as ToolCaller)[vendorTool];
  if (original?.binding.request.kind === 'vendor' && toolContinuation.has(method)) {
    const stored = vendorApproval(tx, original.approvalId);
    if (stored?.actionId === original.binding.actionId && same(stored.request, original.binding.request) &&
        stored.parameterDigest === original.binding.parameterDigest) return;
  }
  throw conflict(commandId, 'runtime.activation');
};

function conflict(correlationId: string, location: string): { error: CommandError } {
  return { error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst', correlationId, location } };
}

// Only the local transition functions can name an expected outgoing writer.
// A JSON command from a client, host or MCP session cannot carry this symbol.
const controlFrom = Symbol('expected incumbent');

// Installed at Task-2's BEGIN IMMEDIATE hook, before receipt lookup and domain writes.
// The identity comes from the local writer worker, never from the request or session.
export function checkWriterEpoch(identity: WriterIdentity): CheckWriteAuthority {
  return (tx, cmd, caller) => {
    if (controlFrom in cmd) {
      const current = currentWriter(tx);
      if (!same(current, cmd[controlFrom]) && !same(current, identity)) throw conflict(cmd.commandId, 'runtime.writer');
      return; // The transition checks its ticket or selection before updating any row.
    }
    const phase = writerPhase(tx, identity);
    if (phase === 'stale' || phase === 'released') throw conflict(cmd.commandId, 'runtime.writer');
    checkPlacementWrite(tx, cmd, caller);
    if (phase === 'acquired') allowedDuringHandoff(tx, cmd, caller);
  };
}

// Opening an existing live database must not run the candidate's pending DDL.
// First installation uses openCompanyDatabase; takeover applies DDL inside acquire.
export function openRuntimeDatabase(options: CompanyDatabase, { initializeEmpty = false } = {}) {
  const { path, company } = options;
  const db = new DatabaseSync(pathToFileURL(path).href + '?mode=rw');
  try {
    db.exec('PRAGMA busy_timeout=500');
    // SQLite can leave an empty file if the process exits during first installation.
    // Never run the installer on a published schema; takeover owns its migrations.
    if (initializeEmpty && emptyCompanySchema(db)) {
      db.close();
      return openCompanyDatabase(options);
    }
    verifyCompany(db, company);
    db.exec('PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;' +
      'PRAGMA secure_delete=ON; PRAGMA wal_autocheckpoint=0');
    return db;
  } catch (error) {
    if (db.isOpen) db.close();
    throw error;
  }
}

function compatibility(db: DatabaseSync): DatabaseCompatibility {
  return { schemaVersion: Number(db.prepare('PRAGMA user_version').get()!.user_version),
    minimumEngineVersion: Number(db.prepare('SELECT minimum_engine_version FROM company_state').get()!.minimum_engine_version) };
}

function migrationsAfter(version: number) {
  const directory = join(dirname(findPackageJSON('./', import.meta.url)!), 'migrations');
  const migrations = readdirSync(directory).flatMap(file => {
    const match = /^(\d+)-.*\.sql$/.exec(file);
    return match && Number(match[1]) > version
      ? [{ version: Number(match[1]), sql: readFileSync(join(directory, file), 'utf8') }] : [];
  }).sort((a, b) => a.version - b.version);
  const digest = createHash('sha256').update(JSON.stringify(migrations)).digest('hex');
  return { migrations, digest };
}

function applyCompatible(db: DatabaseSync, before: DatabaseCompatibility, plan: ReturnType<typeof migrationsAfter>) {
  if (before.minimumEngineVersion > engineVersion || !same(compatibility(db), before)) {
    throw new Error('Current database differs from the tested compatibility window');
  }
  for (const step of plan.migrations) {
    db.exec(step.sql);
    db.exec('PRAGMA user_version=' + step.version);
  }
  const after = compatibility(db);
  if (after.minimumEngineVersion !== before.minimumEngineVersion) throw new Error('Migration changes the rollback window');
  return after;
}

// Called on the disposable copy with its own writer transaction. Both paths use
// this signed build's installed migration bytes, never SQL from a ticket.
export function rehearseMigration(db: DatabaseSync) {
  const before = compatibility(db);
  const plan = migrationsAfter(before.schemaVersion);
  db.exec('BEGIN IMMEDIATE');
  try {
    const after = applyCompatible(db, before, plan);
    db.exec('COMMIT');
    return { before, after, migrationDigest: plan.digest };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Construct in the engine's dedicated company writer. Control calls are private
// supervisor RPCs with transaction-specific authority, outside the public catalog.
export function companyEpochWriter(db: DatabaseSync, identity: WriterIdentity) {
  const { company } = identity;
  verifyCompany(db, company);
  const transactions = companyTransactions(db, company, checkWriterEpoch(identity));
  function change<T extends Record<string, unknown>>(method: string, commandId: string, expected: WriterIdentity | undefined,
    run: (tx: WriteTransaction) => T): T {
    const command = { method, commandId, target: company, protocolMajor: 1, params: {}, [controlFrom]: expected };
    const caller = { source: company, principal: 'role' as const, subjectId: identity.engineLaunchId, sourceGeneration: identity.writerEpoch };
    const receipt = transactions.commit<T>(command, caller, tx => ({ status: 'applied', commandId,
      commitSequence: tx.commitSequence, result: run(tx) }));
    if ('error' in receipt) throw receipt.error;
    return receipt.result;
  }
  return {
    transactions,
    start: (previous?: WriterIdentity) => change('runtime.start', identity.engineLaunchId, previous,
      tx => startInstalledWriter(tx, identity, previous)),
    prepared: (launch: PreparedLaunch) => change('runtime.prepared', launch.updateId, identity,
      tx => recordPreparation(tx, identity, launch)),
    handoff: (request: HandoffRequest, positions: (tx: TransactionReader) => ProxyWatermark[], lifetimeMs: number) =>
      change('runtime.handoff', request.updateId, identity, tx => releaseWriter(tx, identity, request, positions, Date.now(), lifetimeMs)),
    acquire(ticket: HandoffTicket) {
      return change('runtime.acquire', ticket.updateId, ticket.previousWriter, tx => acquireWriter(tx, identity, ticket, Date.now(), prepared => {
        const plan = migrationsAfter(prepared.before.schemaVersion);
        if (plan.digest !== prepared.migrationDigest || !same(applyCompatible(db, prepared.before, plan), prepared.after)) {
          throw new Error('Candidate migration differs from the prepared copy');
        }
      }));
    },
    activate: (selection: VersionSelection, readSelection: (updateId: string) => VersionSelection | undefined) =>
      change('runtime.activate', selection.updateId, identity, tx => activateWriter(tx, identity, selection, readSelection(selection.updateId))),
  };
}

// The supervisor can use this read-only snapshot even if both engines have exited.
export function readExecution({ path, company }: CompanyDatabase, updateId: string): ExecutionState {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=500; BEGIN');
    verifyCompany(db, company);
    const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='runtime.writer' AND id='current'").get();
    if (!row) throw new Error('Company has no installed writer');
    const writer = JSON.parse(String(row.value_json)) as WriterIdentity;
    if (!same(writer.company, company)) throw new Error('Writer belongs to a different company');
    const latest = db.prepare(`SELECT value_json FROM current_rows WHERE domain='runtime.activation'
      AND value_json ->> '$.updateId'=? ORDER BY commit_sequence DESC LIMIT 1`).get(updateId);
    const activation: Activation | undefined = latest && JSON.parse(String(latest.value_json));
    return { updateId, writer, ...(activation && { activation }) };
  } finally { db.close(); }
}
