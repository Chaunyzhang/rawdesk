import { failureNotice } from './execution/failure-notice.js';
import { managedToolAdmission } from './execution/managed-tool-admission.js';
import { submitApprovalReport } from './execution/approval-request.js';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, realpathSync, unwatchFile, watchFile } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { BroadcastChannel, Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { macOSLayout, readExecutionScope, operations as baseOps, type CommandError, type FailedReceipt } from '@rawdesk/contracts/base';
import type { CommandEnvelope, CompanyAddress, Message, RecipientReceipt, Receipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { InterruptRound, OpenRound } from '@rawdesk/contracts/driver';
import type { InboxItem } from '@rawdesk/contracts/owner';
import { operations as ownerOps, type OperationTypes as Owner } from '@rawdesk/contracts/owner/operations';
import { getValidator as ownerValidator } from '@rawdesk/contracts/owner/validate';
import type { LedgerScope, WindowReservation } from '@rawdesk/contracts/round';
import { operations as roundOps } from '@rawdesk/contracts/round/operations';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import type { MCPRequest, StreamACK, StreamPosition, TreeChallenge } from '@rawdesk/contracts/tree';
import { archiveBinding, archiveSealedSegments, registerSegment, type ArchivedSegment, type SealedSegment } from '@rawdesk/artifact-store/raw-segments';
import { pinReferences } from '@rawdesk/artifact-store/pin-references';
import { limitTarget, readBudget } from '@rawdesk/budget/limits';
import type { PriceTable } from '@rawdesk/budget/settle';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { recordRollbackCommand } from '@rawdesk/command-runtime/activation';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import { canonicalOwnerJSON, executeOwnerChange, executeSetGrant, issueOwnerChallenge, readOwnerGrants, type RegisteredOwnerControl } from '@rawdesk/command-runtime/owner-authorize';
import type { AuthenticatedCaller, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { engineAt, localFailure, readLocalIdentity, socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { assignOccupant, type OccupantSettings } from '@rawdesk/occupancy/attempt';
import type { CompanyPreset, PresetRole } from '@rawdesk/organization/preset';
import { record } from '@rawdesk/owner-inbox/item';
import { grantRef } from '@rawdesk/privacy/grant';
import { workPrompt } from '@rawdesk/privacy/injection';
import { openCompanyDatabase, startCompanyThread, serveCompanyThread, verifyCompany, watermark, type CompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { managedToolCaller, openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';
import { applyBaselineMutation, prepareBaseline } from '@rawdesk/sqlite-store/backup/snapshot';
import type { ConfigurationVersion } from '@rawdesk/sqlite-store/backup/verify';
import { createActivationPort } from './runtime/activate.js';
import { bindRuntimeWriter, handoffWithSource, resumeCheckpoint, stoppedHandoffSource } from './runtime/handoff.js';
import { prepareCandidate, type PreparationSpace } from './runtime/prepare.js';
import { installedBuildPaths, registerMergedUpdate, runtimeBuildId, buildManifestFile, buildPublicKeyFile,
  type UpdaterPort } from '@rawdesk/command-runtime/update-ports';
import { getValidator as updateValidator } from '@rawdesk/contracts/update/validate';
import type { BuildRef, ProxyWatermark, SignedBuild, UpdateObservation, UpdateStatus, UpdateTicket, VersionSelection, WriterIdentity } from '@rawdesk/contracts/update';
import { beginRoundReconnect, confirmRoundReconnect, confirmTree, consumeOpenPermit, dispatchWake, injectForOpen,
  markUnconfirmed, requireReconnectedReport, takeOpen } from './execution/dispatch.js';
import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import { dispatchIntervention, finishTreeControl, ingestControlResponse, ingestInterventionReport, interventionAssembly, interventionMailHandler,
  interruptHandler, interruptUnconfirmed, mailNotSent, mailUnconfirmed, recordTreeControl, takeInterrupt, takeInterventionMail } from './execution/intervene.js';
import { collectControlEvent, indexRoundControls, readRoundActivity } from './execution/round-activity.js';
import { driverHandshakeAck, InvalidDriverReport } from './execution/ingest.js';
import { attemptRef, deliveryRef, intentRef, lostRoundHost, put, occupancyAssembly, prepareMailWake, roleWorkspace, type MailIntent, type WakeRequest } from './execution/wake.js';
import { mailHandlers, startEngine, type EngineAssembly } from './server.js';

import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';
import { operations as workOps } from '@rawdesk/contracts/work/operations';
import type { Assignment, Delivery, SessionToken, Worktree } from '@rawdesk/contracts/work';
import { createDeliveryStore, registered } from '@rawdesk/artifact-store/delivery';
import { readAssignment } from '@rawdesk/assignments/work';
import { assignmentHandlers, workReadDomains, workScope, workViews } from '@rawdesk/command-runtime/assignment-commands';
import { issueSessionToken, registerSessionToken, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import { operations as interventionOps } from '@rawdesk/contracts/intervention/operations';
import { getValidator as interventionValidator } from '@rawdesk/contracts/intervention/validate';
import { operations as originalOps } from '@rawdesk/contracts/original/operations';
import { getValidator as originalValidator } from '@rawdesk/contracts/original/validate';
import type { OriginalRecord, CollectionPosition } from '@rawdesk/contracts/original';
import type { ControlReadings, Correction, InterruptReceipt, LiveControlReadings, TreeControlEvidence } from '@rawdesk/contracts/intervention';
import type { ApprovalCard, ManagedAction } from '@rawdesk/contracts/approval';
import { operations as approvalOps } from '@rawdesk/contracts/approval/operations';
import { getValidator as approvalValidator } from '@rawdesk/contracts/approval/validate';
import { ApprovalError, approvalIdFor, approvalRef, matchesRule, rules } from '@rawdesk/approvals/decision';
import { approvalReadDomains, executeApprovalOwnerChange, readApprovalCard, readApprovalRules, recheckManagedApproval, refreshManagedApproval,
  requestApprovalHandler, type LookupManagedAction } from '@rawdesk/command-runtime/managed-action';
import { bindManagedTool, createManagedToolLedger, type ManagedToolSource, type OriginalToolRequest,
  type ToolObservation } from '@rawdesk/system-integrations/git/managed-tools';
import type { OriginalSource, RoundAttempt } from '@rawdesk/contracts/round';
import type { TransactionPort } from '@rawdesk/command-runtime/ports';
import type { AuthenticatedRoundLink, BudgetPort } from '@rawdesk/command-runtime/round-ports';
import { readOriginalGraph, workRecordId, type GraphAccess } from '@rawdesk/search-views/original-links';
import { originalId } from '@rawdesk/memory/originals';
import { interruptCommandRef } from '@rawdesk/occupancy/interrupt';
import { recordDelivery, queuedDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { committedMail, finalRoundSource, consumeFinal, readFinalChanges, readFinalPosition, applyFinalCollection, resolveFinalChange,
  originalOwnership, type FinalChange, type FinalEntry, type FinalEvidence } from './memory/consume-final.js';
import { dispatchStatus } from '@rawdesk/occupancy/close-worker';
import { hasRole } from '@rawdesk/organization/workers';
import { readWorktree, worktreeRef, worktrees } from '@rawdesk/workspaces/trees';
import { wakesRole, startCompanyReader, type CompanyRead, type CompanySnapshot } from '@rawdesk/sqlite-store/read-worker';
import { createSessionIdentity } from './mcp/identity.js';
import type { createWorktreeHolder } from '@rawdesk/system-integrations/git/worktree';
import { callCli, createSessionServer, createSessionTools } from './mcp/server.js';

interface ExecutionConfig {
  executable: string; configDir: string; model: string; accountRef: string; accountConfigVersion: string; driverVersion: string;
  currency: string; estimatedMicros: number; estimateSource: string; windows: WindowReservation[];
  priceTable?: PriceTable;
  // Only references and destination variable names are configuration. Values never go in the DB.
  credentials?: Record<string, Record<string, string>>;
}
function executionConfig(root: string): ExecutionConfig | undefined {
  try { return JSON.parse(readFileSync(join(root, 'execution.json'), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
type Preparation = { previousWriter: WriterIdentity; updateId: string; nextBuild: BuildRef;
  nextEngineLaunchId: string; signed: SignedBuild; space: PreparationSpace };
type Start = Parameters<typeof startEngine>[0] & {
  build: BuildRef; previous: WriterIdentity[]; initial?: CompanyAddress[]; candidate?: WriterIdentity; prepare?: Preparation;
};
const runtimeKey = process.env.RAWDESK_EXECUTION_LINK;
const privateMethod = 'runtime.writerControl';
type Cut = { proxyWatermarks: ProxyWatermark[] };

function sources(options: Pick<Start, 'endpoint'>, cut: Cut) {
  return {
    ticketLifetimeMs: 60_000,
    proxyWatermarks: () => cut.proxyWatermarks,
    readSelection(updateId: string) {
      // Read synchronously inside activateWriter's transaction, including after revocation.
      const journal = JSON.parse(readFileSync(join(options.endpoint.instanceRoot, 'supervisor-updates.json'), 'utf8'));
      const latest = journal.updates.at(-1);
      return latest?.updateId === updateId ? latest.selection as VersionSelection | undefined : undefined;
    },
  };
}

function companyFile(options: Pick<Start, 'endpoint'>, companyId: string) {
  return macOSLayout.companyDatabase(options.endpoint.instanceRoot, companyId);
}

// Keep the managed bytes with the version that was actually used. In an older
// company a missing version can be recovered only from an exactly matching source.
function configurationBytes(tx: WriteTransaction, options: Start, version: ConfigurationVersion) {
  const { kind, ownerId, roleKey } = version;
  if (!isDeepStrictEqual(version.execution, options.instance)) throw new Error('Configuration belongs to another execution instance');
  const ref = { domain: 'backups.configuration', id: JSON.stringify([kind, ownerId, version.version, roleKey ?? null]) };
  const stored = tx.readRow(ref);
  if (stored) return String(stored.value.contents);
  let contents: string;
  if (kind === 'account') {
    const config = executionConfig(options.endpoint.instanceRoot);
    if (!config || config.accountRef !== ownerId || config.accountConfigVersion !== version.version) return;
    contents = canonicalOwnerJSON(config);
  } else if (kind === 'settings') {
    const role = tx.readRow({ domain: 'organization.role', id: ownerId });
    if (!role || String(role.version) !== version.version) return;
    contents = canonicalOwnerJSON(role.value);
  } else {
    const directory = join(options.presets, 'default');
    contents = readFileSync(join(directory, 'company.json'), 'utf8');
    const preset: CompanyPreset = JSON.parse(contents);
    if (preset.id !== ownerId || String(preset.version) !== version.version ||
        (roleKey !== undefined && !preset.roles.includes(roleKey))) return;
    if (roleKey !== undefined) contents = readFileSync(join(directory, 'roles', roleKey + '.json'), 'utf8');
  }
  tx.apply({ rows: [{ ref, expectedVersion: 0, next: { version: 1, value: { contents } } }] });
  return contents;
}

function nativeUpdater(file: string, company: CompanyAddress, toolPath: string): UpdaterPort {
  async function invoke(command: string, input: object) {
    const child = spawn(file, [command, company.instanceId, company.companyId], { env: { PATH: toolPath } });
    // The updater writes build output to stderr and ends failures with a diagnostic.
    let tail = '';
    child.stderr.pipe(process.stderr, { end: false });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      tail = (tail + chunk).slice(-4096);
    });
    const [output, [code, signal]] = await Promise.all([
      text(child.stdout), once(child, 'close'), pipeline([JSON.stringify(input)], child.stdin).catch(error => {
        if (error.code !== 'EPIPE') throw error;
      }),
    ]);
    if (code !== 0) {
      const diagnostic = tail.trim().split(/\r?\n/).slice(-3).join('\n');
      throw new Error(diagnostic || `RawDeskUpdater ${command} failed (${signal ?? code})`);
    }
    return JSON.parse(output);
  }
  return { signBaseline: manifest => invoke('sign-baseline', manifest),
    buildCandidate: (ticket, baseline) => invoke('build-candidate', { ticket, baseline }) };
}

function buildFailureReason(error: unknown) {
  if (error instanceof Error) return error.message;
  const problem = (error as { error?: CommandError } | null)?.error;
  return problem ? problem.code + ' / ' + problem.location : String(error);
}

// This worker belongs to the locked supervisor. Its installed engine code supplies the
// compatible read-only reader even when the currently selected engine is offline.
function serveRuntimeControl(endpoint: LocalEndpoint, key: string, toolPath: string) {
  const { instance } = readLocalIdentity(endpoint);
  const path = (company: CompanyAddress) => {
    if (company.instanceId !== instance.instanceId || company.deviceId !== instance.deviceId) throw localFailure('INSTANCE_MISMATCH');
    return companyFile({ endpoint }, company.companyId);
  };
  async function writerCall(writer: WriterIdentity, action: string, value: unknown) {
    const reply = await engineAt(endpoint, writer.engineLaunchId).command({ method: privateMethod,
      protocolMajor: 1, commandId: randomUUID(), target: writer.company, params: { key, writer, action, value } });
    if ('error' in reply) throw { error: reply.error };
    return reply.result;
  }
  function manifestAt(directory: string): SignedBuild {
    const signed: SignedBuild = JSON.parse(readFileSync(join(directory, buildManifestFile), 'utf8'));
    if (!validSignedBuild(signed) || basename(directory) !== runtimeBuildId(signed.manifest.build))
      throw new Error('Installed manifest differs from its version directory');
    const point = readFileSync(join(endpoint.instanceRoot, buildPublicKeyFile));
    const bytes = Buffer.from(canonicalOwnerJSON(signed.manifest));
    const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
    if (point.length !== 65 || point[0] !== 4 || signed.proof.publicKeyRef !== 'sha256:' + digest(point) ||
        signed.proof.manifestDigest !== digest(bytes)) throw new Error('Invalid installed manifest or public key digest');
    const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
    if (!verify('sha256', bytes, publicKey, Buffer.from(signed.proof.signature, 'base64'))) throw new Error('Invalid build signature');
    return signed;
  }
  async function prepareMerge(writer: WriterIdentity, actionId: string, repository: string, updateId: string = randomUUID(), stoppedLaunchId?: string) {
    const root = endpoint.instanceRoot;
    const running = installedBuildPaths(writer.build);
    let step = '登记更新票据';
    try {
      const { sourceRepository } = manifestAt(join(root, running.directory)).manifest;
      if (repository !== sourceRepository) return;
      const registration = await writerCall(writer, 'registerMerge', { actionId, sourceRepository, updateId });
      const ticket = registration.ticket as UpdateTicket | undefined;
      if (!ticket) return;
      updateId = ticket.updateId;
      port.postMessage({ buildStatus: registration.status });
      step = '准备基线';
      const updater = nativeUpdater(join(root, running.updater), writer.company, toolPath);
      const baseline = await mergeBaseline(writer, updateId, updater, stoppedLaunchId);
      if (baseline.state === 'active') return;
      step = '构建候选';
      const signed = await updater.buildCandidate(ticket, baseline.baseline);
      step = '核对候选';
      if (!validSignedBuild(signed) || !isDeepStrictEqual(signed,
        manifestAt(join(root, installedBuildPaths(signed.manifest.build).directory)))) {
        throw new Error('Updater result differs from the installed signed candidate');
      }
      step = '发布候选';
      const { status } = await writerCall(writer, 'publishCandidate', { actionId, updateId, signed });
      port.postMessage({ buildStatus: status });
    } catch (error) {
      const reason = `候选没有构建成功，停在${step}。原因：${buildFailureReason(error)}`;
      const { status } = await writerCall(writer, 'buildFailed', { actionId, updateId, reason });
      port.postMessage({ buildStatus: status });
    }
  }
  async function mergeBaseline(writer: WriterIdentity, updateId: string, updater: UpdaterPort, stoppedLaunchId?: string) {
    const root = endpoint.instanceRoot;
    const { company } = writer;
    const database = { company, path: path(company) };
    const directory = dirname(database.path);
    const configurations = new Map<string, string>();
    return prepareBaseline({
      instanceRoot: root, database, engineLaunchId: writer.engineLaunchId, ...(stoppedLaunchId && { stoppedLaunchId }),
      write: request => writerCall(writer, 'baselineMutation', request),
      async configurationFile(version) {
        const { contents } = await writerCall(writer, 'configurationBytes', version) as { contents: string };
        const digest = createHash('sha256').update(contents).digest('hex');
        configurations.set(digest, contents);
        return { file: digest, digest };
      },
      async pinReferences(files, dest) {
        const configuration = await mkdtemp(join(dest, '.configuration-'));
        try {
          for (const [digest, contents] of configurations) await writeFile(join(configuration, digest), contents, { mode: 0o600 });
          return await pinReferences(files, dest, { configuration, asset: join(directory, 'artifacts'), segment: join(root, 'archive') });
        } finally { await rm(configuration, { recursive: true, force: true }); }
      },
      updater,
    }, updateId);
  }
  function* companyDatabases() {
    const directory = join(endpoint.instanceRoot, 'companies');
    for (const entry of existsSync(directory) ? readdirSync(directory, { withFileTypes: true }) : []) {
      if (!entry.isDirectory() || !entry.name.startsWith('company-')) continue;
      const company = { ...instance, companyId: decodeURIComponent(entry.name.slice(8)) };
      if (!existsSync(path(company))) continue;
      const db = new DatabaseSync(path(company), { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout=500; BEGIN');
        verifyCompany(db, company);
        yield { company, db };
      } finally { db.close(); }
    }
  }
  async function handle(message: { action: string; value: any; stopped?: boolean; positions?: ProxyWatermark[] }) {
    const { action, value, stopped, positions = [] } = message;
    const cut = { proxyWatermarks: positions };
    async function stoppedCall<T>(writer: WriterIdentity, run: (source: ReturnType<typeof stoppedHandoffSource>) => T) {
      const db = openRuntimeDatabase({ company: writer.company, path: path(writer.company) });
      try { return await run(stoppedHandoffSource(db, writer, sources({ endpoint }, cut))); }
      finally { db.close(); }
    }
    const activation = createActivationPort({
      databasePath: path,
      handoffSource: writer => ({
        handoff: request => stopped
          ? stoppedCall(writer, source => source.handoff(handoffWithSource(endpoint.instanceRoot, request)))
          : writerCall(writer, 'handoff', { request, positions }),
      }),
      endpoint: writer => ({
        activate: selection => writerCall(writer, 'activate', selection),
        acquire: ticket => writerCall(writer, 'acquire', ticket),
      }),
    });
    switch (action) {
      case 'prepareMerge': return prepareMerge(value.writer, value.actionId, value.repository, value.updateId, value.stoppedLaunchId);
      case 'buildStatus': {
        let latest: { status: UpdateStatus; updatedAtMs: number } | undefined;
        for (const { db } of companyDatabases()) {
          const row = db.prepare(`SELECT value_json FROM current_rows WHERE domain='runtime.buildStatus'
            AND (? IS NULL OR value_json ->> '$.status.updateId' = ?)
            ORDER BY commit_sequence DESC LIMIT 1`).get(value.updateId ?? null, value.updateId ?? null);
          if (row) {
            const build = JSON.parse(String(row.value_json));
            if (!latest || build.updatedAtMs > latest.updatedAtMs) latest = build;
          }
        }
        return latest;
      }
      case 'recordRollback': {
        const { writer, updateId, source } = value;
        // The outgoing epoch normally recorded the event with the handoff.
        // A command joining an interrupted or completed rollback still needs an event.
        const db = new DatabaseSync(path(writer.company), { readOnly: true });
        try {
          verifyCompany(db, writer.company);
          const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='runtime.rollbackCommand' AND id=?").get(source.key);
          if (row && JSON.parse(String(row.value_json)).updateId === updateId) return;
        } finally { db.close(); }
        return writerCall(writer, 'recordRollback', { updateId, source });
      }
      case 'readExecution': return activation.readExecution(value.company, value.updateId);
      case 'handoff': return activation.handoff(value);
      case 'acquire': return activation.acquire(value);
      case 'activate': return activation.activate(value);
      case 'prepared': return stopped
        ? stoppedCall(value.previousWriter, source => source.prepared(value))
        : writerCall(value.previousWriter, 'prepared', value);
      case 'writer': return writerCall(value.writer, value.action, value.value);
      case 'inspect': {
        const writers: WriterIdentity[] = [];
        const initial: CompanyAddress[] = [];
        const merges: { company: CompanyAddress; actionId: string; repository: string; updateId?: string; retentionOwner?: string }[] = [];
        const publications: { ticket: UpdateTicket; candidate: BuildRef; initiatingRoleId: string }[] = [];
        for (const { db, company } of companyDatabases()) {
          const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='runtime.writer' AND id='current'").get();
          if (row) writers.push(JSON.parse(String(row.value_json)));
          else initial.push(company);
          const pending = db.prepare(`SELECT r.id, a.value_json ->> '$.binding.target.pullRequest.repository' AS repository,
              h.value_json ->> '$.job.engineLaunchId' AS owner, t.value_json ->> '$.updateId' AS updateId
            FROM current_rows r JOIN current_rows a ON a.domain='approvals.action' AND a.id=r.id
            JOIN current_rows d ON d.domain='approvals.mergeBranch' AND d.id=r.id
              AND d.value_json ->> '$.defaultBranch'=a.value_json ->> '$.binding.target.targetBranch'
            LEFT JOIN current_rows s ON s.domain='runtime.buildStatus' AND s.id=r.id
            LEFT JOIN current_rows t ON t.domain='runtime.updateTicket' AND t.id=r.value_json ->> '$.consumptionId'
            LEFT JOIN current_rows b ON b.domain='runtime.build' AND b.id=t.value_json ->> '$.updateId'
            LEFT JOIN current_rows h ON h.domain='backups.retention' AND h.id='company'
            WHERE r.domain='approvals.result' AND r.value_json ->> '$.state'='confirmed'
              AND a.value_json ->> '$.binding.target.kind'='pullRequestMerge' AND b.id IS NULL
              AND s.value_json ->> '$.status.stage' IS NOT 'failed'
            ORDER BY r.commit_sequence`);
          for (const merge of pending.iterate()) merges.push({ company, actionId: String(merge.id), repository: String(merge.repository),
            ...(typeof merge.updateId === 'string' && { updateId: merge.updateId }),
            ...(typeof merge.owner === 'string' && { retentionOwner: merge.owner }) });
          const builds = db.prepare(`SELECT b.value_json AS build,t.value_json AS ticket,
            a.value_json ->> '$.binding.mailbox.role.roleId' AS role FROM current_rows b
            JOIN current_rows t ON t.domain='runtime.updateTicket' AND t.value_json ->> '$.updateId'=b.id
            JOIN current_rows a ON a.domain='approvals.action' AND a.id=t.value_json ->> '$.mergeReceipt.actionId'
            WHERE b.domain='runtime.build' ORDER BY b.commit_sequence`);
          for (const pub of builds.all()) publications.push({ ticket: JSON.parse(String(pub.ticket)),
            candidate: JSON.parse(String(pub.build)).manifest.build, initiatingRoleId: String(pub.role) });
        }
        return { writers, initial, merges, publications };
      }
      case 'manifest': return manifestAt(value.directory);
      default: throw new Error('Unknown supervisor control request');
    }
  }
  const port = parentPort!;
  port.on('message', ({ id, ...message }) => {
    void handle(message).then(result => port.postMessage({ id, result }), error => port.postMessage({ id, error }));
  });
}
const validSignedBuild = updateValidator('#/definitions/SignedBuild');
type OwnerCommand<K extends keyof Owner> = WireCommandEnvelope & { method: K; target: CompanyAddress; params: Owner[K]['params'] };

const maxControlIdBytes = 128;

// The engine thread publishes the ASCII byte length after writing the ID and P-256
// point. A zero length means the desktop has yet to enroll.
function controls(options: Start, shared: SharedArrayBuffer) {
  const idLength = new Int32Array(shared, 0, 1);
  const idBytes = Buffer.from(shared, idLength.byteLength, maxControlIdBytes);
  const keyBytes = Buffer.from(shared, idLength.byteLength + idBytes.length);
  let cached: RegisteredOwnerControl | undefined;
  function key(point: Buffer) {
    return createPublicKey({
      format: 'jwk', key: {
        kty: 'EC', crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url')
      }
    });
  }
  function load() {
    if (Atomics.load(idLength, 0)) return;
    let record;
    try { record = JSON.parse(readFileSync(join(options.endpoint.instanceRoot, 'owner-control.json'), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const { controlId } = record;
    const point = Buffer.from(record.publicKey, 'base64');
    if (typeof controlId !== 'string' || controlId.length === 0 || controlId.length > maxControlIdBytes ||
      /[^\x00-\x7f]/.test(controlId) || point.length !== 65 || point[0] !== 4 || record.publicKey !== point.toString('base64'))
      throw localFailure('ACCESS_DENIED');
    key(point);
    idBytes.write(controlId, 0, 'ascii');
    point.copy(keyBytes);
    Atomics.store(idLength, 0, controlId.length);
  }
  function forCaller(caller: AuthenticatedCaller) {
    const length = Atomics.load(idLength, 0);
    if (caller.principal !== 'owner' || !isDeepStrictEqual(caller.source, options.instance) || !length) return;
    return cached ??= { address: options.instance, controlId: idBytes.toString('ascii', 0, length), publicKey: key(keyBytes) };
  }
  return { load, forCaller };
}

type ReadCompany = (query: CompanyRead) => Promise<CompanySnapshot>;
type ReadContext = Parameters<NonNullable<EngineAssembly['readers']>[string]>[1];
type Reader = NonNullable<EngineAssembly['readers']>[string];
const groups = [
  { operations: approvalOps, getValidator: approvalValidator },
  { operations: baseOps, getValidator: baseValidator }, { operations: workOps, getValidator: workValidator },
  { operations: interventionOps, getValidator: interventionValidator }, { operations: originalOps, getValidator: originalValidator },
  { operations: roundOps, getValidator: roundValidator }, { operations: ownerOps, getValidator: ownerValidator },
];
type ViewMethod = keyof typeof workReadDomains;

function failure(reason: unknown, commandId: string) {
  const value = reason as Partial<CommandError> & { error?: CommandError };
  const error = value?.error ?? value;
  return error?.code && error.location && error.retry ? { error: { code: error.code, location: error.location,
    retry: error.retry, correlationId: commandId } } : localFailure('EFFECT_UNKNOWN', commandId);
}

type Holder = ReturnType<typeof createWorktreeHolder> & {
  releaseTree(seat: Pick<MailIntent['round'], 'role' | 'occupancyGeneration'> & { tree: OpenRound['tree'] }): Promise<void>;
  closeWorker(seat: Pick<MailIntent['round'], 'role' | 'occupancyGeneration'> & { trees: OpenRound['tree'][] }): Promise<void>;
};
async function holder<K extends keyof Holder>(options: Start, method: K, argument: Parameters<Holder[K]>[0]): Promise<Awaited<ReturnType<Holder[K]>>> {
  return broker<Awaited<ReturnType<Holder[K]>>>(options, { holder: { method, argument } });
}
async function broker<T>(options: Start, payload: object): Promise<T> {
  const socket = createConnection(join(socketDirectory(options.endpoint), 'dispatch-' + options.launch + '.sock'));
  try {
    await once(socket, 'connect');
    const lines = createInterface({ input: socket });
    const reply = lines[Symbol.asyncIterator]().next();
    socket.write(JSON.stringify({ token: process.env.RAWDESK_EXECUTION_LINK, ...payload }) + '\n');
    const line = await reply;
    if (line.done) throw localFailure('EFFECT_UNKNOWN');
    const response = JSON.parse(line.value);
    if (response.error) throw response;
    return response.value;
  } finally { socket.destroy(); }
}

function deliveryStore(options: Start, companyId: string, read: ReadCompany) {
  return createDeliveryStore({
    holder: options.instance,
    root: join(options.endpoint.instanceRoot, 'companies', 'company-' + encodeURIComponent(companyId), 'artifacts'),
    worktrees: { resolve: ref => holder(options, 'resolve', ref), identify: tree => holder(options, 'identify', tree) },
    async readCompany(company, project) {
      const { rows } = await read({ domains: ['assignments.assignment', 'workspaces.worktree', 'artifacts.version', 'session.token'] });
      return project({ company, readRow: ref => rows.find(r => r.ref.domain === ref.domain && r.ref.id === ref.id)?.row });
    },
    canRead(tx, caller, assignment) {
      if (caller.principal === 'owner') return true;
      const session = (caller as ReturnType<typeof sessionCaller>).session;
      return session?.role.companyId === tx.company.companyId && session.businessId === assignment.businessId &&
        tx.readRow({ domain: 'session.token', id: session.tokenDigest })?.value.revoked === false;
    },
  });
}

type SourceContext = ReturnType<FinalEvidence['mail']>;
type ApprovalReader = Parameters<LookupManagedAction>[0];
function originalTool(tx: ApprovalReader, source: ManagedToolSource, id: string): OriginalToolRequest | undefined {
  const { round, tree, binding } = source;
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value as RoundAttempt<'wire'> | undefined;
  if (!intent || !attempt || id !== binding.actionId || !isDeepStrictEqual(intent.round, round) ||
      !isDeepStrictEqual(intent.tree, tree) || !isDeepStrictEqual(attempt.binding.round, round)) return;
  const { request } = binding;
  let originalRef: string;
  if (request.kind === 'vendor') {
    const evidence = tx.readRow({ domain: 'execution.finalEvidence', id })?.value;
    if (!evidence || evidence.kind !== 'action') return;
    const fact = JSON.parse(String(evidence.body));
    if (fact.vendorRequestId !== request.vendorRequestId || fact.toolCallId !== request.toolCallId ||
        fact.parameterDigest !== binding.parameterDigest || !isDeepStrictEqual(fact.target, request.target)) return;
    originalRef = String(evidence.originalRef);
  } else {
    if (request.connectionId !== tree.launchId) return;
    originalRef = request.connectionId + '/' + request.requestId;
  }
  const frozen = source.credentialRef && intent.credentials.find(([ref]) => ref === source.credentialRef);
  if (source.credentialRef && !frozen) return;
  const owner = readExecutionScope(tx.company.companyId, attempt.binding);
  const fields = owner.scope === 'business' && !attempt.binding.scope ? { businessId: owner.businessId } : owner;
  return { binding: { ...binding, ...fields, originalAction: { ...(attempt.binding.scope && fields), sourceId: id, originalRef, round, holder: intent.execution,
    commandId: intent.commandId, causeId: intent.causeId, settingsVersion: attempt.binding.settingsVersion },
    execution: intent.execution,
    mailbox: { role: round.role, conversationId: intent.conversationId, messageId: 'approval.mail/' + id } },
    ...(frozen && { credential: { credentialRef: frozen[0], version: frozen[1] } }), coverage: source.coverage };
}

function lookupTool(source?: ManagedToolSource | null): LookupManagedAction {
  return (tx, id) => {
    if (!source) return;
    const original = originalTool(tx, source, id);
    if (original) return bindManagedTool(original, source.observed);
  };
}
function observeTool(options: Start, company: CompanyAddress, actionId: string, pinBase?: boolean, mode: 'fresh' | 'read' | 'last' = 'fresh') {
  return broker<ManagedToolSource | null>(options, { approval: { company, actionId, pinBase, cached: mode === 'last', preview: mode === 'read' } });
}
function observationError(error: unknown, commandId: string): CommandError {
  const problem = failure(error, commandId).error;
  return problem.location === 'local' ? { ...problem, location: '暂时无法核对原调用的执行状态。' } : problem;
}
type ApprovalView = { card: ApprovalCard<'wire'> } | { observe: string; pinBase: boolean };
type RoundControlView = { tree?: OpenRound['tree']; lastControl?: InterruptReceipt };
type FinalQuery =
  | { kind: 'position' } | { kind: 'changes'; after: number } | { kind: 'resolve'; change: FinalChange }
  | { kind: 'roundActivity'; request: WorkRequest<'conversation.readRounds'>; caller: AuthenticatedCaller }
  | { kind: 'graph'; request: WorkRequest<'memory.graph'>; caller: AuthenticatedCaller }
  | { kind: 'assignment'; request: WorkRequest<'assignments.read'>; caller: AuthenticatedCaller }
  | { kind: 'assignments'; request: WorkRequest<'assignments.list'> }
  | { kind: 'approval'; request: WorkRequest<'approvals.read'>; caller: AuthenticatedCaller; source?: ManagedToolSource | null; stored?: boolean }
  | { kind: 'controlReadings'; request: WorkRequest<'occupancy.controlReadings'> }
  | { kind: 'status'; request: WorkRequest<'occupancy.interruptStatus' | 'conversation.deliveryStatus'> };


const startFinalReader = (options: CompanyDatabase) =>
  startCompanyThread<FinalQuery, unknown, CompanyDatabase & { finalReader: true }>(new URL(import.meta.url), { ...options, finalReader: true });
const finalReaders = new Map<string, ReturnType<typeof startFinalReader>>();
function finalReader(options: Start, companyId: string) {
  const path = companyFile(options, companyId);
  let reader = finalReaders.get(path);
  if (!reader) {
    reader = startFinalReader({ path, company: { ...options.instance, companyId } });
    finalReaders.set(path, reader);
  }
  return reader;
}
const closeFinalReaders = () => Promise.all([...finalReaders.values()].map(reader => reader.close()));

function serveFinalReader(options: CompanyDatabase) {
  const db = new DatabaseSync(options.path, { readOnly: true });
  const { company } = options;
  verifyCompany(db, company);
  const byKey = db.prepare('SELECT * FROM current_rows WHERE domain=? AND id=?');
  function row<T>(domain: string, id: string): T | undefined {
    const result = byKey.get(domain, id);
    return result && JSON.parse(String(result.value_json));
  }
  function required<T>(domain: string, id: string): T {
    const value = row<T>(domain, id);
    if (!value) throw new Error('Missing source ' + domain + '/' + id);
    return value;
  }
  // The message that woke a round can itself be a dispatch or a delivery. Use
  // its canonical source key for reply edges, as for the assignment projection.
  function messageSource(messageId: string) {
    const mail = required<Message<'wire'>>('conversations.message', messageId);
    if (mail.causeKind === 'assignment' && mail.causeId) {
      const assignment = row<Assignment>('assignments.assignment', mail.causeId);
      if (assignment?.origin.messageId === messageId) return { holder: company, sourceId: assignment.assignmentId };
      const delivery = db.prepare("SELECT id FROM current_rows WHERE domain='assignments.delivery' AND json_extract(value_json,'$.mail.messageId')=?").get(messageId);
      if (delivery) return { holder: company, sourceId: String(delivery.id) };
    }
    return { holder: company, sourceId: messageId };
  }
  const evidence: FinalEvidence = {
    mail(id) {
      const mail = required<Message<'wire'>>('conversations.message', id);
      const reply = row<OriginalSource<'wire'> & SourceContext>('execution.mailSource', id);
      const correction = row<Correction>('conversations.correction', id)?.originalAction;
      const source = correction ?? reply;
      const context = reply ?? row<SourceContext>('execution.mailContext', id);
      if (!context) throw new Error('Missing original mail time: ' + id);
      const role = source?.round.role ?? context.role;
      if (!role) throw new Error('Missing original mail role: ' + id);
      return { ...originalOwnership(company.companyId, mail.scope || mail.businessId ? mail : context),
        occurredAtMs: context.occurredAtMs, role,
        ...(source ? { round: source.round, settingsVersion: source.settingsVersion } :
          context.round && { round: context.round, settingsVersion: context.settingsVersion }),
        ...(mail.causeKind === 'message' && mail.causeId && { replyTo: messageSource(mail.causeId) }) };
    },
    round(source) {
      const { kind, body, businessId, companyId, scope, occurredAtMs, conversationId, author, approvalAction } =
        required<OriginalRecord<'wire'> & { approvalAction?: OriginalSource }>('execution.finalEvidence', source.sourceId);
      if (kind !== 'result' && kind !== 'action') throw new Error('Invalid round source');
      return { kind, ...(approvalAction && { approvalAction }), context: { body, ...(businessId && { businessId }), ...(scope && { scope }), ...(companyId && { companyId }), occurredAtMs, ...(conversationId !== undefined && { conversationId }),
        author: author ?? { ...company, kind: 'role', subjectId: source.round.role.roleId } } };
    },
    approval(approval) {
      const { binding } = required<ManagedAction>('approvals.action', approval.actionId);
      const mail = required<Message<'wire'>>('conversations.message', binding.mailbox.messageId);
      const { occurredAtMs } = required<SourceContext>('execution.mailContext', mail.messageId);
      return { author: mail.sender, body: mail.body, occurredAtMs, commandId: mail.commandId };
    },
    owner: () => ({ ...company, kind: 'owner', subjectId: 'owner' }),
    event: () => [],
  };
  function access(caller: AuthenticatedCaller): GraphAccess {
    return { canFollow: () => true, canRead() {
      if (caller.principal === 'owner') return true;
      const session = (caller as ReturnType<typeof sessionCaller>).session;
      return !!session && isDeepStrictEqual({ ...company, roleId: session.role.roleId }, session.role) &&
        row<SessionToken>('session.token', session.tokenDigest)?.revoked === false;
    } };
  }
  function snapshot(): CompanySnapshot { return { watermark: watermark(db), rows: [], events: [] }; }
  function append(page: CompanySnapshot, result: ReturnType<typeof byKey.get>) {
    if (result) page.rows.push({ ref: { domain: String(result.domain), id: String(result.id) },
      row: { version: Number(result.version), value: JSON.parse(String(result.value_json)) }, commitSequence: Number(result.commit_sequence) });
  }
  function status(request: WorkRequest<'occupancy.interruptStatus' | 'conversation.deliveryStatus'>) {
    const page = snapshot();
    if (request.method === 'occupancy.interruptStatus') {
      const ref = interruptCommandRef(request.target, request.params.commandId);
      append(page, byKey.get(ref.domain, ref.id));
      const id = page.rows[0]?.row.value.attemptId;
      if (typeof id === 'string') append(page, byKey.get('occupancy.interrupt', id));
    } else {
      const commandId = request.params.commandId!;
      const ids = row<{ messageIds: string[] }>('execution.mailCommand', commandId)?.messageIds;
      for (const id of ids ?? []) {
        const key = deliveryRef(id, request.target.roleId);
        const delivered = row<RecipientReceipt>(key.domain, key.id);
        if (!isDeepStrictEqual(request.target, delivered?.recipient)) continue;
        const fact = byKey.get('conversations.roundDelivery', key.id);
        if (fact) append(page, fact);
        else if (delivered?.status === 'pending') {
          const mail = required<Message<'wire'>>('conversations.message', id);
          const assignment = mail.causeId && row<Assignment>('assignments.assignment', mail.causeId);
          if ((!assignment || assignment.origin.messageId !== id || assignment.offeredTo?.roleId === request.target.roleId) &&
              wakesRole(db, request.target, mail)) append(page, byKey.get('conversations.message', id));
        }
        if (isDeepStrictEqual(row<Correction>('conversations.correction', id)?.message.role, request.target))
          append(page, byKey.get('conversations.correction', id));
      }
    }
    return page;
  }
  serveCompanyThread<FinalQuery, unknown>(query => {
    if (query.kind === 'graph') {
      const { request } = query;
      const { recordId, source, ...filter } = request.params;
      // Conversation tools return message IDs. Dispatch and delivery messages
      // are collected under their domain object's source ID.
      let sourceKey = source;
      let localId = source?.sourceId;
      if (recordId && !byKey.get('memory.original', recordId)) {
        let parts;
        try { parts = JSON.parse(recordId); } catch { /* local source ID */ }
        if (Array.isArray(parts) && parts.length === 3 && typeof parts[0] === 'string' && typeof parts[1] === 'string' && typeof parts[2] === 'string' &&
            ((parts[0] === company.deviceId && parts[1] === company.instanceId) || row<OriginalSource>('memory.roundSource', parts[2]))) {
          localId = parts[2];
          sourceKey = { holder: { deviceId: parts[0], instanceId: parts[1] }, sourceId: parts[2] };
        } else localId = recordId;
      }
      if (localId && (!sourceKey || (sourceKey.holder.deviceId === company.deviceId && sourceKey.holder.instanceId === company.instanceId)) &&
          row<Message>('conversations.message', localId)) sourceKey = messageSource(localId);
      if (localId && !sourceKey) sourceKey = row<OriginalSource>('memory.roundSource', localId) ?? { holder: company, sourceId: localId };
      const params = sourceKey ? { ...filter, recordId: originalId(sourceKey) } : request.params;
      const grants = access(query.caller);
      const graph = readOriginalGraph(db, { ...request, params }, grants, 1);
      if (graph.status === 'empty' && localId) {
        const source = row<OriginalSource>('memory.roundSource', localId);
        const reply = byKey.get('execution.mailSource', localId);
        const raw = source && evidence.round(source);
        const pending = raw && source ? finalRoundSource(raw.kind, source, raw.context, raw.replyTo, raw.approvalAction).record :
          reply ? committedMail(db, localId, Number(reply.commit_sequence), evidence.mail(localId, Number(reply.commit_sequence))).record : undefined;
        if (pending && originalId(pending) === (params.recordId ?? originalId(request.params.source!)) && grants.canRead(pending)) {
          graph.items.push(pending);
          graph.status = 'ok';
        }
      }
      graph.position.filter = request.params;
      return graph;
    }
    db.exec('BEGIN');
    try {
      switch (query.kind) {
        case 'roundActivity': return readRoundActivity(db, query.request, query.caller);
        case 'position': return readFinalPosition(db);
        case 'changes': return readFinalChanges(db, query.after);
        case 'resolve': return resolveFinalChange(db, query.change, evidence);
        case 'status': return status(query.request);
        case 'controlReadings': {
          const { params: { round }, target, commandId } = query.request;
          const attempt = row<RoundAttempt>('occupancy.attempt', round.attemptId);
          if (!attempt || !isDeepStrictEqual(target, round.role) || !isDeepStrictEqual(attempt.binding.round, round))
            throw localFailure('INVALID_ARGUMENT', commandId);
          return { tree: attempt.tree, lastControl: row<InterruptReceipt>('occupancy.interrupt', round.attemptId) };
        }
        case 'approval': {
          const tx: ApprovalReader = { company, readRow(ref) {
            const r = byKey.get(ref.domain, ref.id);
            return r && { version: Number(r.version), value: JSON.parse(String(r.value_json)) };
          } };
          let observe: string | undefined;
          try {
            const card = readApprovalCard(tx, query.request.params, query.caller, query.stored ? undefined : (tx, id) => {
              if (query.source === undefined) observe = id;
              return lookupTool(query.source)(tx, id);
            });
            if (observe) return { observe, pinBase: card.action.binding.target.baseSha !== undefined };
            if (!card.report) {
              const attemptId = card.action.binding.originalAction.round.attemptId;
              const speech = db.prepare(`SELECT value_json ->> '$.body' AS body,commit_sequence,id FROM current_rows
                WHERE domain IN ('execution.finalEvidence','execution.mailSource') AND value_json ->> '$.round.attemptId'=?
                  AND (value_json ->> '$.activity.kind'='speech' OR value_json ->> '$.kind'='reply')
                  AND value_json ->> '$.activity.parentToolCallId' IS NULL
                UNION ALL SELECT m.value_json ->> '$.body',m.commit_sequence,m.id FROM current_rows c
                  JOIN current_rows m ON m.domain='conversations.message' AND m.id=c.id
                  WHERE c.domain='execution.mailContext' AND c.value_json ->> '$.round.attemptId'=?
                    AND m.value_json ->> '$.sender.kind'='role' AND m.id<>?
                ORDER BY commit_sequence DESC,id DESC LIMIT 1`).get(attemptId, attemptId, card.action.binding.mailbox.messageId);
              if (speech) card.latestSpeech = String(speech.body);
            }
            return { card };
          } catch (error) {
            if (query.request.params.actionId !== undefined && error instanceof ApprovalError &&
                error.code === 'INVALID_ARGUMENT' && error.location === 'approvalId') {
              throw { error: { code: 'NOT_FOUND', location: 'params.actionId', retry: 'correctInput', correlationId: query.request.commandId } };
            }
            throw failure(error, query.request.commandId);
          }
        }
        case 'assignments': {
          const { target, params, commandId } = query.request;
          const assignments = db.prepare(`SELECT a.value_json FROM current_rows a WHERE a.domain='assignments.assignment'
            AND (a.value_json ->> '$.origin.role.roleId' = ? OR a.value_json ->> '$.offeredTo.roleId' = ?
              OR a.id IN (SELECT id FROM current_rows WHERE domain='assignments.claim' AND value_json ->> '$.claimant.role.roleId' = ?)
              OR a.id IN (SELECT value_json ->> '$.assignmentId' FROM current_rows WHERE domain='assignments.delivery'
                AND value_json ->> '$.sender.role.roleId' = ?))
            ORDER BY a.commit_sequence,a.id`).all(target.roleId, target.roleId, target.roleId, target.roleId);
          return { assignments: assignments.map(r => JSON.parse(String(r.value_json))), position: { target, filter: params,
            watermark: watermark(db), snapshotId: commandId, connectionGeneration: 1, complete: true } };
        }
        case 'assignment': {
          const page = snapshot();
          const id = query.request.params.assignmentId;
          append(page, byKey.get('assignments.assignment', id));
          const assignment = page.rows[0]?.row.value as Assignment | undefined;
          append(page, byKey.get('assignments.claim', id));
          const matches = db.prepare("SELECT * FROM current_rows WHERE domain=? AND json_extract(value_json,'$.assignmentId')=? ORDER BY commit_sequence,id");
          for (const result of matches.iterate('assignments.delivery', id)) append(page, result);
          for (const result of matches.iterate('workspaces.worktree', id)) append(page, result);
          if (assignment) {
            const { ownerDeviceId, rootId, relativePath } = assignment.workspace;
            const byCheckout = db.prepare(`SELECT * FROM current_rows WHERE domain='workspaces.worktree'
              AND value_json ->> '$.assignmentId' IS NULL AND value_json ->> '$.checkout.workspace.ownerDeviceId'=?
              AND value_json ->> '$.checkout.workspace.rootId'=? AND value_json ->> '$.checkout.workspace.relativePath'=?`);
            for (const result of byCheckout.iterate(ownerDeviceId, rootId, relativePath)) append(page, result);
          }
          for (const item of page.rows.filter(item => item.ref.domain === 'assignments.delivery')) {
            const delivery = item.row.value as Delivery;
            append(page, byKey.get('conversations.message', delivery.mail.messageId));
            for (const ref of delivery.artifacts) {
              const artifact = byKey.get('artifacts.version', JSON.stringify([ref.holder.deviceId, ref.holder.instanceId, ref.artifactId, ref.version]));
              append(page, artifact);
              if (artifact) append(page, byKey.get('workspaces.worktree', JSON.parse(String(artifact.value_json)).worktreeId));
            }
          }
          const grants = access(query.caller);
          try { return workViews(page, source => workRecordId(db, source, grants))['assignments.read'](query.request); }
          catch (error) { throw failure(error, query.request.commandId); }
        }
      }
    } finally { db.exec('ROLLBACK'); }
  }, () => db.close());
}

function controlReaders(options: Start): Record<string, Reader> {
  const readers = interventionAssembly.readers!;
  const byCommand: Reader = async function* (wire, ctx) {
    const request = wire as WorkRequest<'conversation.deliveryStatus' | 'occupancy.interruptStatus'>;
    if (request.params.commandId === undefined) { yield* readers[wire.method]!(wire, ctx); return; }
    ctx.company(request.target.companyId);
    const page = await finalReader(options, request.target.companyId).request({ kind: 'status', request }) as CompanySnapshot;
    yield* readers[wire.method]!(wire, { ...ctx, company: () => ({ changed: ctx.signal, read: async () => page }) });
  };
  return { 'conversation.deliveryStatus': byCommand, 'occupancy.interruptStatus': byCommand,
    async *'occupancy.controlReadings'(wire, ctx) {
      const request = wire as WorkRequest<'occupancy.controlReadings'>;
      const { round } = request.params;
      ctx.company(request.target.companyId);
      const { tree, lastControl } = await finalReader(options, request.target.companyId).request({ kind: 'controlReadings', request }) as RoundControlView;
      const live = tree && await broker<LiveControlReadings | null>(options, {
        treeControl: { action: 'read', tree, round, requestId: request.commandId },
      });
      yield { round, ...(lastControl && { lastControl }), ...(live && { live }) } satisfies ControlReadings;
    },
    async *'conversation.readRounds'(wire, ctx) {
      const request = wire as WorkRequest<'conversation.readRounds'>;
      ctx.company(request.target.companyId);
      yield await finalReader(options, request.target.companyId).request({ kind: 'roundActivity', request, caller: ctx.caller });
    },
    async *'memory.graph'(wire, ctx) {
      const request = wire as WorkRequest<'memory.graph'>;
      ctx.company(request.target.companyId);
      yield await finalReader(options, request.target.companyId).request({ kind: 'graph', request, caller: ctx.caller });
    },
  };
}

function workReaders(options: Start): Record<string, Reader> {
  const views = Object.keys(workReadDomains) as ViewMethod[];
  const readView: Reader = async function* (wire, ctx) {
    const company = wire.target as CompanyAddress;
    const method = wire.method as ViewMethod;
    if (method === 'assignments.read') {
      ctx.company(company.companyId);
      yield await finalReader(options, company.companyId).request({ kind: 'assignment', request: wire as WorkRequest<'assignments.read'>, caller: ctx.caller });
      return;
    }
    const snapshot = await ctx.company(company.companyId).read({ domains: workReadDomains[method] });
    const view = workViews(snapshot, () => undefined);
    try {
      switch (method) {
        case 'organization.listWorkers': yield view[method](wire as WorkRequest<typeof method>, 1); break;
        case 'occupancy.dispatchStatus': yield view[method](wire as WorkRequest<typeof method>); break;
      }
    } catch (error) { throw failure(error, wire.commandId); }
  };
  return {
    ...Object.fromEntries(views.map(method => [method, readView])),
    async *'assignments.list'(wire, ctx) {
      const request = wire as WorkRequest<'assignments.list'>;
      ctx.company(request.target.companyId);
      yield await finalReader(options, request.target.companyId).request({ kind: 'assignments', request });
    },
    async *'artifacts.read'(wire, ctx) {
      const request = wire as WorkRequest<'artifacts.read'>;
      const company = ctx.company(request.target.companyId);
      try { yield await deliveryStore(options, request.target.companyId, query => company.read(query)).read(request, ctx.caller); }
      catch (error) { throw failure(error, wire.commandId); }
    },
  };
}

type SessionHandler = (command: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
function readTools(readers: Record<string, Reader>, context: Omit<ReadContext, 'caller'>) {
  const handlers = new Map<string, SessionHandler>();
  for (const { operations } of groups) for (const [method, op] of Object.entries(operations)) {
    const reader = readers[method];
    if (op.kind !== 'query' || !reader) continue;
    handlers.set(method, async (command, caller) => {
      for await (const value of reader(command, { ...context, caller })) return value;
      throw localFailure('HOST_OFFLINE', command.commandId);
    });
  }
  return handlers;
}

// This private envelope travels over the existing authenticated, instance-selected local link.
// Only the nested command and the verified role ever reach the receipt writer.
const cliMethods = { 'session.query': { kind: 'query' }, 'session.command': { kind: 'command' } } as const;
function cliWire(wire: unknown): boolean {
  if (!baseValidator('#/definitions/CommandEnvelope')(wire)) return false;
  const { target, params, commandId } = wire as WireCommandEnvelope;
  const inner = params.command as WireCommandEnvelope;
  return typeof params.secret === 'string' && !!target.companyId && inner?.commandId === commandId &&
    isDeepStrictEqual(inner?.target, target);
}

function assemble(options: Start): EngineAssembly {
  const enrollment = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + maxControlIdBytes + 65);
  const control = controls(options, enrollment);
  control.load();
  const validateOwner = ownerValidator();
  const assembly: EngineAssembly = {
    writerEntry: new URL(import.meta.url), writerData: { options, enrollment },
    groups: [
      { operations: { [privateMethod]: { kind: 'command' } }, validate: wire => !!runtimeKey &&
        (wire as WireCommandEnvelope)?.params?.key === runtimeKey && (wire as WireCommandEnvelope).method === privateMethod },
      ...interventionAssembly.groups!, { operations: originalOps, validate: originalValidator() },
      { operations: approvalOps, validate(wire) {
        control.load();
        return approvalValidator()(wire);
      } },
      { operations: workOps, validate: workValidator() }, { operations: cliMethods, validate: cliWire },
      { operations: roundOps, validate: roundValidator() }, {
      operations: ownerOps, validate(wire) {
        if (!validateOwner(wire)) return false;
        control.load();
        return true;
      }
    }],
    readers: {
      ...occupancyAssembly.readers, ...controlReaders(options), ...workReaders(options),
      async *'approvals.read'(wire, ctx) {
        const request = wire as WorkRequest<'approvals.read'>;
        ctx.company(request.target.companyId);
        const reader = finalReader(options, request.target.companyId);
        const query = { kind: 'approval' as const, request, caller: ctx.caller };
        let view = await reader.request(query) as ApprovalView;
        if ('observe' in view) {
          let source: ManagedToolSource | null;
          try { source = await observeTool(options, request.target, view.observe, view.pinBase, 'read'); }
          catch (error) {
            const { card } = await reader.request({ ...query, stored: true }) as { card: ApprovalCard<'wire'> };
            const pending = !card.result && !card.consumption && (card.approval.state === 'pending' || card.approval.state === 'approved');
            yield pending ? { ...card, reason: [card.reason, observationError(error, request.commandId).location].filter(Boolean).join(' ') } : card;
            return;
          }
          view = await reader.request({ ...query, source }) as { card: ApprovalCard<'wire'> };
        }
        yield view.card;
      },
      async *'approvals.readRules'(wire, ctx) {
        const company = wire.target as CompanyAddress;
        const { rows } = await ctx.company(company.companyId).read({ domains: approvalReadDomains['approvals.readRules'] });
        try {
          yield readApprovalRules({ company, readRow: ref => rows.find(r => r.ref.id === ref.id)?.row },
            ctx.caller, control.forCaller(ctx.caller));
        } catch (error) { throw failure(error, wire.commandId); }
      },
      async *'session.query'(wire, ctx) {
        const command = wire.params.command as WireCommandEnvelope;
        const company = ctx.company(wire.target.companyId!);
        const secret = String(wire.params.secret);
        const snapshot = await company.read({ domains: ['session.token'] });
        const identity = createSessionIdentity(d => snapshot.rows.find(r => r.ref.id === d)?.row.value as SessionToken | undefined, () => []);
        const tools = createSessionTools(groups, readTools(assembly.readers!, ctx));
        yield await callCli(tools, identity, secret, ctx.caller.source, options.instance, command);
      },
      async *'conversation.read'(wire, ctx) {
        const { target, params } = wire as CommandEnvelope<'conversation.read'>;
        if (params.cursor !== undefined) throw localFailure('INVALID_ARGUMENT', wire.commandId);
        const snapshot = await ctx.company(target.companyId).read({ mailbox: { roleId: target.roleId, after: 0,
          ...(params.conversationId !== undefined && { conversationId: params.conversationId }) } });
        yield { messages: snapshot.rows.filter(r => r.ref.domain === 'conversations.message').map(r => r.row.value),
          deliveries: snapshot.rows.filter(r => r.ref.domain === 'conversations.delivery').map(r => r.row.value),
          position: { snapshotId: randomUUID(), target, filter: params, watermark: snapshot.watermark, complete: true, connectionGeneration: 1 } };
      },
      async *'conversation.subscribe'(wire, context) {
        const { target, params } = wire as CommandEnvelope<'conversation.subscribe'>;
        const company = context.company(target.companyId);
        const channel = new BroadcastChannel(options.launch + '/' + target.companyId);
        let committed = new AbortController();
        channel.onmessage = () => { committed.abort(); committed = new AbortController(); };
        let after = params.afterSequence;
        try {
          while (!context.signal.aborted) {
            const wake = AbortSignal.any([context.signal, company.changed, committed.signal]);
            const snapshot = await company.read({
              mailbox: {
                roleId: target.roleId, after,
                ...(params.conversationId !== undefined && { conversationId: params.conversationId })
              }
            });
            after = Math.max(after, snapshot.watermark);
            const messages: Message[] = [];
            const deliveries: RecipientReceipt[] = [];
            for (const { ref, row } of snapshot.rows) {
              if (ref.domain === 'conversations.message') messages.push(row.value as Message);
              else deliveries.push(row.value as RecipientReceipt);
            }
            if (messages.length || deliveries.length) yield { messages, deliveries, commitSequence: after };
            if (!wake.aborted) await once(wake, 'abort');
          }
        } finally { channel.close(); }
      },
      async *'budget.read'(wire, context) {
        const company = wire.target as CompanyAddress;
        const snapshot = await context.company(company.companyId).read({ domains: ['budget.limit', 'budget.ledger'] });
        const config = executionConfig(options.endpoint.instanceRoot);
        const params = wire.params as Parameters<typeof readBudget>[2];
        if (params.companyId !== undefined && params.companyId !== company.companyId) throw localFailure('INVALID_ARGUMENT', wire.commandId);
        const currency = config?.currency ?? snapshot.rows.map(row => row.row.value.scope as LedgerScope)
          .find(scope => (scope.kind === 'company' && scope.scopeId === company.companyId) ||
            (scope.kind === 'business' && scope.scopeId === params.businessId))?.currency ?? 'USD';
        yield readBudget(company, currency, params, snapshot);
      },
      async *'privacy.listGrants'(wire, context) {
        const request = wire as OwnerCommand<'privacy.listGrants'>;
        yield await readOwnerGrants(request.target, request, context.caller, control.forCaller(context.caller), 1,
          query => context.company(request.target.companyId).read(query));
      },
      'inbox.list': (wire, context) => inbox(wire, context, !!control.forCaller(context.caller)),
      'inbox.read': (wire, context) => inbox(wire, context, !!control.forCaller(context.caller)),
    }
  };
  return assembly;
}
async function* inbox(wire: WireCommandEnvelope, context: Parameters<NonNullable<EngineAssembly['readers']>[string]>[1], trusted: boolean) {
  const company = wire.target as CompanyAddress;
  const snapshot = await context.company(company.companyId).read({ domains: ['owner-inbox.item'] });
  if (wire.params.companyId !== undefined && wire.params.companyId !== company.companyId) throw localFailure('INVALID_ARGUMENT', wire.commandId);
  const items = snapshot.rows.map(r => r.row.value as InboxItem<'wire'>).filter(item =>
    (trusted || item.visibility !== 'owner') && (wire.params.scope !== 'company' || item.scope === 'company') &&
    (!wire.params.businessId || item.businessId === wire.params.businessId));
  if (wire.method === 'inbox.read') {
    const item = items.find(i => i.itemId === wire.params.itemId);
    if (!item) throw localFailure('ACCESS_DENIED', wire.commandId);
    yield item;
  } else {
    if (wire.params.cursor) throw localFailure('INVALID_ARGUMENT', wire.commandId);
    yield {
      items, position: {
        target: company, filter: wire.params, connectionGeneration: 1, complete: true,
        watermark: snapshot.watermark, snapshotId: randomUUID()
      }
    };
  }
};

function indexMail(tx: WriteTransaction, mail: Message<'wire'>) {
  const key = { domain: 'execution.mailCommand', id: mail.commandId };
  const prior = tx.readRow(key)?.value.messageIds as string[] | undefined;
  put(tx, key, { messageIds: [...prior ?? [], mail.messageId] });
}

function startCollection(options: Start, company: CompanyAddress, db: DatabaseSync, transactions: TransactionPort) {
  const reader = finalReader(options, company.companyId);
  const publications = new BroadcastChannel(options.launch + '/published');
  const stopped = new AbortController();
  let changed = new AbortController();
  const writer: TransactionPort = { commit(command, caller, run) {
    let sourceChanged = false;
    let published = false;
    const result = transactions.commit(command, caller, tx => run({ ...tx, apply(changes) {
      tx.apply(changes);
      if (changes.events?.length) {
        sourceChanged = true;
        for (const event of changes.events) collectControlEvent(db, tx, event, caller, Date.now());
      }
      for (const { ref, next } of changes.rows ?? []) {
        if (ref.domain === 'runtime.build' || (ref.domain === 'approvals.result' &&
            next.value.state === 'confirmed' && typeof next.value.resultCommit === 'string')) published = true;
        if (ref.domain === 'occupancy.current' && next.value.sessionId) {
          configurationBytes(tx, options, { execution: options.instance, kind: 'account', ownerId: String(next.value.accountRef),
            version: String(next.value.accountConfigVersion) });
        }
        if (ref.domain === 'organization.role') {
          configurationBytes(tx, options, { execution: options.instance, kind: 'settings', ownerId: ref.id, version: String(next.version) });
        }
        if ((ref.domain === 'organization.company' || ref.domain === 'organization.role') && typeof next.value.presetId === 'string') {
          configurationBytes(tx, options, { execution: options.instance, kind: 'preset', ownerId: next.value.presetId,
            version: String(next.value.presetVersion), ...(ref.domain === 'organization.role' && { roleKey: String(next.value.key) }) });
        }
        if (ref.domain === 'conversations.message') {
          const mail = next.value as Message<'wire'>;
          const approval = mail.causeKind === 'action' && mail.causeId && !mail.recipients.length
            ? tx.readRow({ domain: 'approvals.action', id: mail.causeId })?.value as ManagedAction<'wire'> | undefined : undefined;
          const original = approval?.binding.mailbox.conversationId === mail.conversationId ? approval.binding.originalAction : undefined;
          const role = original?.round.role ?? (mail.sender.kind === 'role' ? { ...company, roleId: mail.sender.subjectId } : mail.recipients[0]);
          const session = (caller as ReturnType<typeof sessionCaller>).session;
          const scope = workScope(tx, mail.scope || mail.businessId ? mail : session ?? {}, mail.recipients[0] ?? role);
          const owner = !mail.scope && scope.scope === 'business' ? { businessId: scope.businessId } : scope;
          const attemptId = session && tx.readRow({ domain: 'occupancy.current', id: session.role.roleId })?.value.attemptId;
          const attempt = typeof attemptId === 'string' && tx.readRow(attemptRef(attemptId))?.value as RoundAttempt<'wire'> | undefined;
          const own = attempt && !attempt.terminalSourceId && isDeepStrictEqual(attempt.tree, session.tree) &&
            isDeepStrictEqual(attempt.binding.round.role, role);
          put(tx, { domain: 'execution.mailContext', id: ref.id }, { occurredAtMs: Date.now(), ...owner, role,
            ...(original ? { round: original.round, settingsVersion: original.settingsVersion } : own && { round: attempt.binding.round, settingsVersion: attempt.binding.settingsVersion }) });
          indexMail(tx, mail);
          sourceChanged = true;
        }
        if (ref.domain === 'memory.roundSource' || ref.domain === 'approvals.action' || ref.domain === 'approvals.decision')
          sourceChanged = true;
        // Assignment and terminal-reply handlers also write wake markers. Each
        // actually addressed letter must be available to the active round.
        if (ref.domain === 'wakeups.mail' && next.value.status === 'pending' && typeof next.value.messageId === 'string') {
          const role = next.value.recipient as RoleAddress;
          const id = next.value.messageId;
          if (!tx.readRow(roundDeliveryRef(id, role))) {
            const mail = tx.readRow({ domain: 'conversations.message', id })?.value as Message | undefined;
            if (mail?.commitSequence === tx.commitSequence) tx.apply(recordDelivery(tx, queuedDelivery(mail, role)));
          }
        }
      }
    } }));
    if (published && !('error' in result)) publications.postMessage({ published: true });
    if (sourceChanged && !('error' in result)) { changed.abort(); changed = new AbortController(); }
    return result;
  } };
  const owner: AuthenticatedCaller = { principal: 'owner', subjectId: 'owner', sourceGeneration: 1, source: options.instance };
  const internal = (method: string) => ({ protocolMajor: 1, commandId: randomUUID(), method, target: company, params: {} });
  let finished: Promise<void> | undefined;
  function start() {
    if (finished) return;
    const upgrade = internal('execution.indexMailCommands');
    transactions.commit(upgrade, owner, tx => {
      indexRoundControls(db, tx, owner);
      const marker = { domain: 'execution.mailIndex', id: 'byCommand' };
      if (!tx.readRow(marker)) {
        for (const r of db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.message' ORDER BY commit_sequence,id").iterate()) {
          indexMail(tx, JSON.parse(String(r.value_json)));
        }
        put(tx, marker, { indexed: true });
      }
      return { status: 'applied', commandId: upgrade.commandId, result: {}, commitSequence: tx.commitSequence };
    });
    finished = consumeFinal({
      get sourceChanged() { return changed.signal; },
      position: () => reader.request({ kind: 'position' }) as Promise<CollectionPosition>,
      after: sequence => reader.request({ kind: 'changes', after: sequence }) as Promise<FinalChange[]>,
      resolve: change => reader.request({ kind: 'resolve', change }) as Promise<FinalEntry[]>,
      async write(batch) {
        const cmd = internal('memory.collectFinal');
        let position!: CollectionPosition;
        transactions.commit(cmd, owner, tx => {
          position = applyFinalCollection(tx, batch);
          return { status: 'applied', commandId: cmd.commandId, result: {}, commitSequence: tx.commitSequence };
        });
        return position;
      },
    }, stopped.signal);
    void finished.catch(error => console.error('Final collection', company.companyId, error));
  }
  return { writer, start, register: (writer: WriterIdentity) => publications.postMessage({ writer }), stop: () => stopped.abort(), async close() {
    stopped.abort();
    try { await finished; } finally { publications.close(); await closeFinalReaders(); }
  } };
}

function companyWriter(options: Start, company: CompanyAddress) {
  const db = existsSync(workerData.path) ? openRuntimeDatabase(workerData) : openCompanyDatabase(workerData);
  const previous = options.previous.find(w => isDeepStrictEqual(w.company, company));
  const candidate = options.candidate && isDeepStrictEqual(options.candidate.company, company) ? options.candidate : undefined;
  const identity: WriterIdentity = candidate ?? { company, build: options.build, engineLaunchId: options.launch,
    writerEpoch: previous?.writerEpoch ?? 1 };
  const cut: Cut = { proxyWatermarks: [] };
  const bound = bindRuntimeWriter(db, identity, sources(options, cut));
  let relinquished = false;
  let active = !candidate;
  if (active) bound.start(previous);
  const collection = startCollection(options, company, db, bound.transactions);
  if (active && !previous) collection.register(identity);
  if (active) collection.start();
  const writer = collection.writer;
  const control = controls(options, workerData.enrollment);
  const committed = new BroadcastChannel(options.launch + '/' + company.companyId);
  const mail = mailHandlers(options.presets, company);
  const root = options.endpoint.instanceRoot;
  const idle = new Map<string, {
    tree: OpenRound['tree']; generation: number; proxyHeader: OpenRound['header'];
    configuration: string; through: number; cliSecret: string; occupancyGeneration: number
  }>();
  const pendingRoles = db.prepare("SELECT value_json FROM current_rows WHERE domain='wakeups.mail' AND value_json->>'$.status'='pending'");
  const sockets = new Set<Socket>();
  let closing = false;
  const actor: AuthenticatedCaller = { source: options.instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  function commit<T>(method: string, run: (tx: WriteTransaction) => T, caller = actor): T {
    const cmd = { protocolMajor: 1, commandId: randomUUID(), method, target: company, params: {} };
    let result!: T;
    const receipt = writer.commit(cmd, caller, tx => {
      result = run(tx);
      return { status: 'applied', commandId: cmd.commandId, commitSequence: tx.commitSequence, result: {} };
    });
    if ('error' in receipt) throw receipt.error;
    return result;
  }
  function buildCommit<T>(method: string, run: (tx: WriteTransaction) => T): T {
    try { return commit(method, run); }
    catch (error) {
      if (!(error instanceof Error) || 'location' in error) throw error;
      throw { ...localFailure('EFFECT_UNKNOWN').error, location: error.message };
    }
  }
  function saveBuildStatus(tx: WriteTransaction, actionId: string, status: UpdateStatus) {
    put(tx, { domain: 'runtime.buildStatus', id: actionId }, { status, updatedAtMs: Date.now() });
    return { status };
  }
  const reader = startCompanyReader(workerData);
  const sessions = createSessionIdentity(digest => {
    const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='session.token' AND id=?").get(digest);
    return row && JSON.parse(String(row.value_json)) as SessionToken;
  }, (_tx, role, generation) => db.prepare(`SELECT id FROM current_rows WHERE domain='session.token'
      AND value_json->>'$.role.roleId'=? AND value_json->>'$.occupancyGeneration'=? AND value_json->>'$.revoked'=0`)
    .all(role.roleId, generation).map(row => String(row.id)));
  const artifactStore = deliveryStore(options, company.companyId, query => reader.request(query));
  function settingsFor(config: ExecutionConfig, relationVersion: number, roleVersion: number) {
    return { execution: options.instance, accountRef: config.accountRef, accountConfigVersion: config.accountConfigVersion,
      accountWindowIds: config.windows.map(w => w.windowId), model: config.model, driverVersion: config.driverVersion,
      relationVersion, settingsVersion: String(roleVersion), grantVersion: 0, ruleVersion: 0 };
  }
  const assignments = assignmentHandlers({
    artifacts: { registered }, sessions,
    settingsFor(tx, _worker, deviceId) {
      const config = executionConfig(root);
      if (!config || deviceId !== options.instance.deviceId)
        throw Object.assign(new Error('Missing local execution configuration'), { code: 'INVALID_ARGUMENT', location: 'execution', retry: 'correctInput' });
      const organization = tx.readRow({ domain: 'organization.company', id: company.companyId })!;
      return settingsFor(config, organization.version, 1);
    },
  });
  const mutations = new Map<string, CommandHandler>(Object.entries(assignments));
  mutations.set('conversation.send', interventionMailHandler(mail('conversation.send')));
  mutations.set('occupancy.interrupt', interruptHandler);
  const liveControls = new Map<string, ReturnType<typeof controlForRound>>();
  function decisionsChanged(actionId?: string, pinBase?: boolean) {
    // A wake carries no authority. The original waiters re-read the writer's decision.
    void broker(options, { approval: { company, changed: true, actionId, pinBase } })
      .catch(error => console.error('Approval notification', company.companyId, error));
  }
  function reportWithApprovals(...args: Parameters<typeof ingestInterventionReport>) {
    const ack = ingestInterventionReport(...args);
    const [, tx, , , , report] = args;
    if (report.kind === 'driver.terminal' || (report.kind === 'driver.vendorReply' && report.outcome !== 'acknowledged')) {
      const match = report.kind === 'driver.terminal' ? [] : [report.vendorRequestId];
      const entries = db.prepare("SELECT id FROM current_rows WHERE domain='approvals.action' AND value_json->>'$.binding.originalAction.round.attemptId'=?" +
        (match.length ? " AND value_json->>'$.binding.request.vendorRequestId'=?" : '')).all(report.target.round.attemptId, ...match);
      for (const entry of entries) tx.apply(refreshManagedApproval(tx, approvalIdFor(String(entry.id)), () => undefined));
    }
    return ack;
  }

  async function external(command: WireCommandEnvelope, caller: AuthenticatedCaller) {
    const role = command.target as RoleAddress;
    const releasing = command.method === 'workspaces.releaseWorktree';
    const artifact = command.method === 'artifacts.register';
    const versioned = releasing ? { versionedRow: () => worktreeRef(String(command.params.worktreeId)) } : {};
    const action = { domain: 'execution.workAction', id: JSON.stringify([caller.source.deviceId, caller.principal,
      caller.subjectId, caller.sourceGeneration, command.commandId]) };
    let authorized = false;
    let tree: Worktree | undefined;
    function references(tx: Parameters<CommandHandler['decide']>[0]) {
      if (!hasRole(tx, role)) throw localFailure('INVALID_ARGUMENT', command.commandId);
      const assignmentId = tree?.assignmentId ?? command.params.assignmentId;
      if (typeof assignmentId === 'string') readAssignment(tx, assignmentId);
    }
    const receipt = writer.commit(command, caller, tx => execute({ commit: (_c, _a, run) => run(tx) }, command, caller, {
      ...versioned,
      decide() {
        const prior = tx.readRow(action)?.value;
        if (prior && !isDeepStrictEqual(prior.command, command)) throw localFailure('WRITE_CONFLICT', command.commandId);
        if (prior?.failure) return prior.failure as FailedReceipt;
        if (!prior) {
          if (releasing || artifact) {
            tree = readWorktree(tx, String(command.params.worktreeId));
            if (!tree || tree.state !== 'active' || !isDeepStrictEqual(tree.worker, role))
              throw localFailure('WRITE_CONFLICT', command.commandId);
          }
          references(tx);
          put(tx, action, { command, state: 'issued' });
          authorized = true;
        }
        return { commandId: command.commandId, status: 'needsReconciliation', ...localFailure('EFFECT_UNKNOWN', command.commandId) };
      },
    }));
    if (!authorized) return receipt;
    let effectConfirmed = false;
    try {
      let handler: CommandHandler;
      if (artifact) {
        const verified = await artifactStore.prepare(command as WorkRequest<'artifacts.register'>, tree!);
        handler = { decide: tx => ({ status: 'applied', result: verified, changes: artifactStore.register(tx, verified) }) };
      } else {
        const verified = releasing ? await holder(options, 'release', tree!) :
          await holder(options, 'create', command as WorkRequest<'workspaces.createWorktree'>);
        handler = { ...versioned, decide(tx) {
          references(tx);
          return { status: 'applied', result: verified, changes: worktrees.record(tx, verified, tree?.version ?? 0) };
        } };
      }
      effectConfirmed = true;
      return writer.commit(command, caller, tx => {
        const result = execute({ commit: (_c, _a, run) => run(tx) }, command, caller, handler);
        if ('error' in result) throw result;
        put(tx, action, { state: 'applied', commitSequence: tx.commitSequence });
        return result;
      });
    } catch (error) {
      const problem = effectConfirmed ? localFailure('EFFECT_UNKNOWN', command.commandId) : failure(error, command.commandId);
      const value: FailedReceipt = { commandId: command.commandId,
        status: problem.error.code === 'EFFECT_UNKNOWN' ? 'needsReconciliation' : 'failed', ...problem };
      commit('execution.workFailure', tx => put(tx, action, { command, failure: value }));
      return value;
    }
  }
  const externalMethods = ['workspaces.createWorktree', 'workspaces.releaseWorktree', 'artifacts.register'];
  const effects = new Map<string, Promise<Receipt>>();
  async function perform(command: WireCommandEnvelope, caller: AuthenticatedCaller): Promise<Receipt> {
    if (command.method === 'approvals.request') {
      const request = command as WorkRequest<'approvals.request', 'wire'>;
      const receipt = await submitApprovalReport(db, writer, request, caller,
        async (id, pin) => lookupTool(await observeTool(options, company, id, pin)));
      if (!('error' in receipt)) {
        committed.postMessage(receipt.commitSequence);
        if (receipt.actionId) decisionsChanged(receipt.actionId, request.params.target.baseSha !== undefined);
      }
      return receipt;
    }
    if (externalMethods.includes(command.method)) {
      const key = JSON.stringify([caller.source.deviceId, caller.principal, caller.subjectId, caller.sourceGeneration, command.commandId]);
      const running = effects.get(key);
      if (running) await running;
      // A concurrent repeat is checked against the persisted digest and current authority.
      const result = external(command, caller);
      effects.set(key, result);
      try { return await result; } finally { if (effects.get(key) === result) effects.delete(key); }
    }
    const handler = mutations.get(command.method);
    if (!handler) throw localFailure('INVALID_ARGUMENT', command.commandId);
    const receipt = execute(writer, command, caller, handler);
    if (!('error' in receipt)) {
      committed.postMessage(receipt.commitSequence);
      if (command.method === 'occupancy.close') {
        const { target: role, params: { occupancyGeneration } } = command as WorkRequest<'occupancy.close'>;
        const trees = db.prepare(`SELECT DISTINCT value_json -> '$.tree' AS tree FROM current_rows
          WHERE domain='occupancy.attempt' AND value_json->>'$.binding.round.role.roleId'=?
          AND value_json->>'$.binding.round.occupancyGeneration'=? AND value_json->>'$.tree.launchId' IS NOT NULL`)
          .all(role.roleId, occupancyGeneration).map(row => JSON.parse(String(row.tree)) as OpenRound['tree']);
        await holder(options, 'closeWorker', { role, occupancyGeneration, trees });
      }
      if (command.method === 'occupancy.interrupt') {
        const { round } = (command as WorkRequest<'occupancy.interrupt'>).params;
        const controls = liveControls.get(round.role.roleId);
        decisionsChanged();
        const evidence = controls?.attemptId === round.attemptId ? await controls.drive() : undefined;
        setImmediate(schedule);
        const row = db.prepare("SELECT value_json, commit_sequence FROM current_rows WHERE domain='occupancy.interrupt' AND id=?").get(round.attemptId)!;
        const result = JSON.parse(String(row.value_json)) as InterruptReceipt;
        if (evidence && !result.treeControl) result.treeControl = evidence;
        return { ...receipt, result, commitSequence: Math.max(receipt.commitSequence, Number(row.commit_sequence)) };
      }
      if (['conversation.send', 'assignments.dispatch', 'assignments.deliver', 'assignments.returnForRework', 'occupancy.resume']
        .includes(command.method)) setImmediate(schedule);
    }
    return receipt;
  }
  const writeHandlers = new Map<string, SessionHandler>(
    [...mutations.keys(), ...externalMethods, 'approvals.request'].map(method => [method, perform]));
  const cliTools = createSessionTools(groups, writeHandlers);
  const readContext = {
    signal: new AbortController().signal,
    company(id: string) {
      if (id !== company.companyId) throw localFailure('ACCESS_DENIED');
      return { changed: this.signal, read: (query: CompanyRead = {}) => reader.request(query) };
    },
  };
  const tools = createSessionTools(groups, new Map([...readTools(assemble(options).readers!, readContext), ...writeHandlers]));

  function budgetFor(config: ExecutionConfig | undefined) {
    return createBudgetPort((binding, currency, version) => {
      const table = config?.priceTable;
      if (config && table?.currency === currency && (!version || table.version === version) &&
        binding.accountRef === config.accountRef && binding.accountConfigVersion === config.accountConfigVersion) return table;
    });
  }
  function controlForRound(round: MailIntent['round'], tree: OpenRound['tree'], link: AuthenticatedRoundLink) {
    let stopping: Promise<TreeControlEvidence> | undefined;
    async function interrupt(command: InterruptRound) {
      const requestId = command.header.requestId;
      let evidence: TreeControlEvidence;
      try {
        evidence = await broker<TreeControlEvidence>(options, { treeControl: { action: 'interrupt', tree, round, requestId } });
      } catch (error) {
        if (!closing) commit('execution.cancelUnknown', tx => interruptUnconfirmed(tx, command));
        throw error;
      }
      if (closing) return evidence;
      return finishTreeControl(evidence, entry => commit('execution.treeControlReceipt', tx => recordTreeControl(tx, entry)));
    }
    async function driveInterrupt() {
      if (stopping) return stopping;
      const command = commit('execution.takeInterrupt', tx => takeInterrupt(tx, round, link));
      if (!command) return;
      stopping = interrupt(command).finally(() => { stopping = undefined; });
      return stopping;
    }
    function driveControl() {
      if (!active || closing) return;
      const interrupt = driveInterrupt().catch(error => {
        console.error('Interrupt', round.attemptId, error.message);
        return undefined;
      });
      void dispatchIntervention(
        async () => commit('execution.takeMail', tx => takeInterventionMail(db, tx, round, 'inRound')),
        async batch => {
          const inputs = batch.inputs.toSorted((a, b) => Number(b.sender.kind === 'owner') - Number(a.sender.kind === 'owner'));
          const message = { method: 'mail', header: { protocolMajor: 1, sender: link.local, receiver: link.peer,
            engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration, requestId: batch.promptId },
            batch: { ...batch, inputs } };
          const reply = await broker<{ notSent: true } | undefined>(options, { control: { launchId: tree.launchId, message } });
          if (reply?.notSent === true && !closing) {
            commit('execution.mailNotSent', tx => mailNotSent(tx, batch.promptId));
            if (liveControls.get(round.role.roleId)?.attemptId !== round.attemptId) setImmediate(schedule);
          }
        },
        async batch => { if (!closing) commit('execution.mailUnknown', tx => mailUnconfirmed(tx, batch.promptId)); }
      ).catch(error => console.error('Round mail', round.attemptId, error.message));
      return interrupt;
    }
    return { attemptId: round.attemptId, drive: driveControl };
  }

  async function wake(role: RoleAddress, unsent?: MailIntent) {
    const config = executionConfig(root);
    if (!config) {
      commit('execution.accountMissing', tx => {
        const roleRow = tx.readRow({ domain: 'organization.role', id: role.roleId });
        const org = tx.readRow({ domain: 'organization.company', id: company.companyId });
        const businessId = String(roleRow?.value.businessId ?? org?.value.businessId);
        const itemId = JSON.stringify(['execution.accountMissing', businessId, role.roleId]);
        const item = record(tx, { itemId, sourceId: itemId, kind: 'execution.accountMissing',
          body: '未配置执行账号', businessId, sourceRole: role, conversationId: 'owner/' + role.roleId,
          status: 'open', visibility: 'business' });
        if (item.rows.length) tx.apply(item);
      });
      return;
    }
    const budget = budgetFor(config);
    const prepared = commit('execution.prepare', tx => {
      if (dispatchStatus(tx, role).paused || tx.readRow({ domain: 'organization.worker', id: role.roleId })?.value.archived) return;
      const definition = tx.readRow({ domain: 'organization.role', id: role.roleId })!;
      const org = tx.readRow({ domain: 'organization.company', id: company.companyId })!;
      const businessId = String(definition.value.businessId ?? org.value.businessId);
      const current = tx.readRow({ domain: 'occupancy.current', id: role.roleId });
      const settings: OccupantSettings = {
        ...settingsFor(config, org.version, definition.version), businessId,
        sessionId: current ? String(current.value.sessionId) : randomUUID()
      };
      let generation = Number(current?.value.occupancyGeneration ?? 0);
      const { grantVersion, ruleVersion, ...desired } = settings;
      if (!current || Object.entries(desired).some(([name, value]) => !isDeepStrictEqual(current.value[name], value))) {
        const priorId = current?.value.attemptId;
        const prior = typeof priorId === 'string' ? tx.readRow(attemptRef(priorId))?.value as RoundAttempt : undefined;
        if (prior && !prior.terminalSourceId && prior.state !== 'released' && !lostRoundHost(tx, prior)) return;
        settings.sessionId = randomUUID();
        tx.apply(assignOccupant(tx, role, settings, generation));
        generation++;
      }
      const round = unsent?.round ?? {
        role, attemptId: randomUUID(), roundId: randomUUID(), sessionId: settings.sessionId,
        occupancyGeneration: generation
      };
      const credentials = config.credentials?.[businessId] ?? {};
      const grants = Object.keys(credentials).map(credentialRef => tx.readRow(grantRef({
        businessId, execution: options.instance, credentialRef
      }))?.version ?? 0);
      const workspace = unsent?.workspace ?? roleWorkspace(db, tx, role, businessId);
      const configuration = JSON.stringify([settings.sessionId, round.occupancyGeneration, businessId, settings.settingsVersion,
        workspace, config.model, config.executable, config.configDir, config.accountConfigVersion,
        config.accountRef, config.driverVersion, credentials, grants]);
      const previous = idle.get(role.roleId);
      const reuse = previous?.configuration === configuration ? previous : undefined;
      const request: WakeRequest = {
        round, tree: unsent?.tree ?? reuse?.tree ?? { treeId: randomUUID(), launchId: randomUUID(), treeGeneration: 1 },
        workspace, credentialRefs: Object.keys(credentials), estimate: {
          intentId: unsent?.intentId ?? randomUUID(), currency: config.currency,
          estimatedMicros: config.estimatedMicros, windows: config.windows, basis: {
            kind: 'estimated', observedAtMs: Date.now(),
            confidence: 'low', reason: '本机账号配置的轮前预估', sourceRef: config.estimateSource
          }
        }
      };
      const intent = prepareMailWake(db, tx, budget, request);
      if (intent) return { intent, businessId, request, credentials, configuration, reuse, previous, systemPrompt: workPrompt(definition.value as PresetRole) };
    });
    if (!prepared) return;
    const { intent, request, credentials, configuration, reuse, systemPrompt } = prepared;
    if (prepared.previous && !isDeepStrictEqual(prepared.previous.tree, intent.tree)) {
      await holder(options, 'releaseTree', { role, occupancyGeneration: prepared.previous.occupancyGeneration, tree: prepared.previous.tree });
    }
    idle.delete(role.roleId);
    const link = {
      local: options.instance, peer: options.instance, engineLaunchId: options.launch,
      connectionGeneration: (reuse?.generation ?? 0) + 1
    };
    const id = intent.round.attemptId;
    const tokenBinding = { role, execution: intent.execution, ...(intent.scope ?? { businessId: prepared.businessId }),
      occupancyGeneration: intent.round.occupancyGeneration, sessionId: intent.round.sessionId, tree: intent.tree };
    const cliSecret = reuse?.cliSecret ?? commit('session.issue', tx => {
      const issued = issueSessionToken(tokenBinding);
      tx.apply(issued.changes);
      return issued.secret;
    });
    const open = async (frame: OpenRound<'wire'>, challenge: TreeChallenge) => {
      const socket = createConnection(join(socketDirectory(options.endpoint), 'dispatch-' + options.launch + '.sock'));
      sockets.add(socket);
      const treeSockets = join(socketDirectory(options.endpoint), intent.tree.launchId);
      const spool = join(root, 'trees', intent.tree.launchId, 'spool');
      const positionFile = join(spool, 'position.json');
      let watching = false;
      const changed = () => { void queueArchive(false); };
      function stopWatching() {
        if (watching) unwatchFile(positionFile, changed);
        watching = false;
      }
      let through = reuse?.through ?? 0;
      const proxyHeader = reuse?.proxyHeader ?? challenge.header;
      let archiving = Promise.resolve();
      function original<T>(action: string, value: unknown) {
        return broker<T>(options, { original: { tree: intent.tree, action, value } });
      }
      function archiveSegment(segment: ArchivedSegment) {
        return relinquished ? original<StreamPosition>('archive', segment)
          : Promise.resolve(commit('execution.archive', tx => registerSegment(tx, segment)));
      }
      async function acknowledge(ack: StreamACK) {
        const consumer = createConnection(join(treeSockets, ack.position.consumer + '.sock'));
        sockets.add(consumer);
        try {
          await once(consumer, 'connect');
          const closed = once(consumer, 'close');
          consumer.end(JSON.stringify(ack) + '\n');
          await closed;
        } finally { sockets.delete(consumer); consumer.destroy(); }
      }
      async function rawBoundary(sealTail: boolean) {
        if (closing) throw new Error('Company writer closing');
        const boundary = createConnection(join(treeSockets, 'seal.sock'));
        sockets.add(boundary);
        let data = '';
        try {
          boundary.write(JSON.stringify({ tree: intent.tree, seal: sealTail,
            header: { ...proxyHeader, requestId: randomUUID() } }) + '\n');
          for await (const chunk of boundary) data += chunk.toString();
        } finally { sockets.delete(boundary); boundary.destroy(); }
        const snapshot: { tree: OpenRound['tree']; positions: StreamPosition[];
          segments: { first: number; last: number }[] } = JSON.parse(data);
        if (!isDeepStrictEqual(snapshot.tree, intent.tree)) throw new Error('Archive tree mismatch');
        return snapshot;
      }
      async function archive(sealTail: boolean) {
        const snapshot = await rawBoundary(sealTail);
        const gap = Math.min(...snapshot.positions.filter(p => p.stream === 'rawOutput')
          .flatMap(p => p.gaps.filter(g => g.last > through).map(g => g.first)));
        async function* segments(): AsyncGenerator<SealedSegment> {
          for (const { first, last } of snapshot.segments) {
            if (last <= through) continue;
            if (first !== through + 1 || last >= gap) throw new Error('Noncontiguous raw output');
            yield { first, last, sourceFile: join(spool, first.toString(16).padStart(16, '0') + '.seg'),
              ...archiveBinding(frame.permit.binding, intent.tree), stream: 'rawOutput' };
          }
        }
        if (!sealTail && !Number.isFinite(gap) && !snapshot.segments.some(segment => segment.last > through)) return;
        await archiveSealedSegments(join(root, 'archive'), segments(), {
          header: () => ({ ...proxyHeader, requestId: randomUUID() }),
          commit: archiveSegment,
          async acknowledge(ack) {
            // The engine now has its own durable company-side copy and range registration.
            await acknowledge(ack);
            await acknowledge({ ...ack, position: { ...ack.position, consumer: 'engine' } });
            through = ack.position.contiguousThrough;
          },
        });
        if (Number.isFinite(gap)) throw new Error('Missing raw output at ' + gap);
        if (sealTail && through > 0) {
          const { positions } = await rawBoundary(false);
          if (!['archive', 'engine'].every(consumer => positions.some(p => p.consumer === consumer &&
            p.stream === 'rawOutput' && p.contiguousThrough >= through))) throw new Error('Unconfirmed raw output ACK');
        }
      }
      function queueArchive(sealTail: boolean) {
        archiving = archiving.then(() => archive(sealTail));
        // The socket reader observes this same rejection before accepting more reports.
        void archiving.catch(() => socket.destroy());
        return archiving;
      }
      async function publishEndpoint() {
        const attach = async (name: string) => {
          const peer = createConnection(join(treeSockets, name));
          sockets.add(peer);
          peer.once('close', () => sockets.delete(peer));
          await once(peer, 'connect');
          const lines = createInterface({ input: peer });
          peer.once('close', () => lines.close());
          return { peer, lines: lines[Symbol.asyncIterator]() };
        };
        const engine = await attach('m-engine.sock');
        const first = await engine.lines.next();
        if (first.done) throw new InvalidDriverReport('Tree proxy closed before MCP registration');
        const url = new URL(first.value);
        if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !/^\/[A-Za-z0-9_-]+$/.test(url.pathname))
          throw new InvalidDriverReport('Invalid tree MCP address');
        const digest = sessionDigest(url.pathname.slice(1));
        const archive = await attach('m-archive.sock');
        commit('session.registerMcp', tx => tx.apply(registerSessionToken(tokenBinding, digest)));
        const server = createSessionServer(tools, sessions, link);
        function ack(consumer: 'engine' | 'archive', sequence: number): StreamACK {
          return { kind: 'tree.ack', tree: intent.tree, header: { ...proxyHeader, requestId: randomUUID() },
            position: { consumer, stream: 'mcpRequest', contiguousThrough: sequence, gaps: [] } };
        }
        async function forward() {
          for await (const line of engine.lines) {
            const request: MCPRequest = JSON.parse(line);
            const session = isDeepStrictEqual(request.tree, intent.tree) ? sessions.authenticate(digest, link.peer) : undefined;
            const reply = relinquished
              ? await original<Awaited<ReturnType<typeof server.forward>>>('mcp', { request, digest, link })
              : await server.forward(request, session);
            engine.peer.write(JSON.stringify(reply) + '\n' + JSON.stringify(ack('engine', request.sequence)) + '\n');
          }
        }
        async function* segments(): AsyncGenerator<SealedSegment> {
          for await (const line of archive.lines) {
            const sequence = Number(line);
            if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error('Invalid MCP archive sequence');
            const active = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.tree.launchId'=? ORDER BY commit_sequence DESC LIMIT 1")
              .get(intent.tree.launchId);
            const binding = active ? (JSON.parse(String(active.value_json)) as RoundAttempt<'wire'>).binding : frame.permit.binding;
            yield { first: sequence, last: sequence, stream: 'mcpRequest', ...archiveBinding(binding, intent.tree),
              sourceFile: join(spool, 'mcp', sequence.toString(16).padStart(16, '0') + '.seg') };
          }
        }
        const archived = archiveSealedSegments(join(root, 'archive'), segments(), {
          header: () => ({ ...proxyHeader, requestId: randomUUID() }),
          commit: archiveSegment,
          acknowledge: async frame => { archive.peer.write(JSON.stringify(frame) + '\n'); },
        });
        void Promise.all([forward(), archived]).catch(error => {
          engine.peer.destroy();
          archive.peer.destroy();
          if (!closing) {
            console.error('Tree MCP channel', intent.tree.launchId, error.message);
            socket.destroy();
          }
        });
        return url.href;
      }
      const controls = controlForRound(intent.round, intent.tree, link);
      let terminalHandled = false;
      try {
        const lines = createInterface({ input: socket });
        socket.once('close', () => lines.close());
        socket.write(JSON.stringify({
          token: process.env.RAWDESK_EXECUTION_LINK, open: frame, challenge, enginePid: process.pid, credentialNames: credentials,
          config: {
            executable: config.executable, configDir: config.configDir, accountRef: config.accountRef,
            accountConfigVersion: config.accountConfigVersion, model: config.model, settingsVersion: frame.permit.binding.settingsVersion,
            systemPrompt
          }
        }) + '\n');
        await once(socket, 'connect');
        let handshaken = false;
        for await (const line of lines) {
          await archiving;
          let message;
          try { message = JSON.parse(line); }
          catch { throw new InvalidDriverReport('Driver sent an invalid JSON line'); }
          if (!message || typeof message !== 'object') throw new InvalidDriverReport('Invalid driver frame');
          if (message.method === 'seal') {
            stopWatching();
            await queueArchive(true);
            terminalHandled = true;
            socket.write(JSON.stringify({ method: 'sealed', id: message.id }) + '\n');
            continue;
          }
          if (relinquished && message.method === 'report') {
            // The host retains this request ID until the newly registered writer ACKs it.
            socket.write(JSON.stringify({ id: message.id, error: 'Writer handed off' }) + '\n');
            continue;
          }
          if (message.method === 'unconfirmed') throw new Error(message.params?.reason || 'Driver launch unconfirmed');
          if (message.method === 'invalidDriverReport') throw new InvalidDriverReport(message.params?.reason || 'Invalid driver report');
          if (message.method === 'opened') continue;
          let result: unknown;
          if (message.method === 'report' && message.params?.kind === 'driver.checkpoint') {
            const checkpoint = message.params;
            if (!isDeepStrictEqual(checkpoint.tree, intent.tree) || checkpoint.challenge !== challenge.challenge ||
              !isDeepStrictEqual(checkpoint.header, { ...challenge.header, sender: link.peer, receiver: link.local }))
              throw new InvalidDriverReport('Wrong driver checkpoint');
            handshaken = true;
            result = { handshake: driverHandshakeAck };
          } else {
            if (!handshaken) throw new Error('Driver handshake missing');
            switch (message.method) {
              case 'credentials': {
                const environment: Record<string, string> = Object.create(null);
                const { businessId } = frame.permit.binding;
                if (businessId !== undefined) commit('execution.inject', tx => injectForOpen(tx, {
                  peer: link.peer, round: intent.round, businessId, inject(ref, value) { environment[credentials[ref]!] = value; }
                },
                  scope => !Object.hasOwn(credentials, scope.credentialRef) ? undefined : process.env['RAWDESK_CREDENTIAL_' + createHash('sha256').update(JSON.stringify([
                    company.companyId, scope.businessId, scope.execution.deviceId, scope.execution.instanceId, scope.credentialRef
                  ])).digest('hex')]));
                result = { ...environment, RAWDESK_SESSION_TOKEN: cliSecret, RAWDESK_INSTANCE: company.instanceId, RAWDESK_INSTANCE_ROOT: root,
                  RAWDESK_ROLE: JSON.stringify(role), RAWDESK_WORKSPACE: JSON.stringify(intent.workspace) };
                break;
              }
              case 'consume':
                if (!isDeepStrictEqual(message.params, frame.permit)) throw new Error('Wrong open permit');
                result = commit('execution.consume', tx => consumeOpenPermit(tx, budget, frame.permit));
                break;
              case 'confirm':
                commit('execution.identity', tx => confirmTree(tx, id, link, message.params));
                if (!reuse) result = await publishEndpoint();
                if (!watching) {
                  watchFile(positionFile, { interval: 250 }, changed);
                  watching = true;
                  void queueArchive(false);
                }
                break;
              case 'report':
                if (message.params?.kind === 'driver.terminal') {
                  stopWatching();
                  await queueArchive(true);
                }
                if (!message.params || !driverValidator()(message.params))
                  throw new InvalidDriverReport('Invalid driver report');
                result = commit('execution.report', tx => message.params.kind === 'driver.controlResponse'
                  ? ingestControlResponse(db, tx, budget, link, intent.tree, id, message.params)
                  : reportWithApprovals(db, tx, budget, link, intent.tree, message.params));
                committed.postMessage(result);
                const report = message.params;
                if (report.kind === 'driver.roundOpened') liveControls.set(role.roleId, controls);
                if (report.kind === 'driver.roundOpened' || report.kind === 'driver.cancelReady' || report.kind === 'driver.toolResult')
                  controls.drive();
                if (message.params?.kind === 'driver.terminal') {
                  liveControls.delete(role.roleId);
                  terminalHandled = true;
                  idle.set(role.roleId, { tree: intent.tree, generation: link.connectionGeneration, proxyHeader, configuration,
                    through, cliSecret, occupancyGeneration: intent.round.occupancyGeneration });
                  setImmediate(schedule);
                }
                break;
              default: throw new InvalidDriverReport('Unrecognized driver frame');
            }
          }
          socket.write(JSON.stringify({ id: message.id, result }) + '\n');
        }
        if (!closing && !terminalHandled) throw new Error('Driver connection closed');
      } finally {
        if (liveControls.get(role.roleId) === controls) liveControls.delete(role.roleId);
        if (idle.get(role.roleId)?.generation === link.connectionGeneration &&
          idle.get(role.roleId)?.tree.launchId === intent.tree.launchId) idle.delete(role.roleId);
        stopWatching();
        sockets.delete(socket);
        socket.destroy();
        try { await archiving; }
        catch (error) {
          if (!closing && !relinquished) commit('execution.archiveFailed', tx => {
            const ref = attemptRef(id);
            const attempt = tx.readRow(ref)?.value;
            if (attempt && !attempt.terminalSourceId && attempt.state !== 'released' && attempt.state !== 'needsReconciliation')
              put(tx, ref, { ...attempt, state: 'needsReconciliation' });
          });
          throw error;
        }
      }
    };
    await dispatchWake(request, link, {
      prepare: async () => intent, takeOpen: async (attempt, connection, challenge) =>
        commit('execution.dispatch', tx => takeOpen(tx, attempt, connection, challenge, options.buildId)), open,
      unconfirmed: async attempt => { if (!closing && !relinquished) commit('execution.unconfirmed', tx => markUnconfirmed(tx, attempt)); }
    });
  }
  function schedule() {
    if (closing || !active) return;
    for (const row of pendingRoles.all()) {
      const role = JSON.parse(String(row.value_json)).recipient as RoleAddress;
      const drive = liveControls.get(role.roleId);
      if (drive) drive.drive();
      else void wake(role).catch(error => console.error('Mail wake', role.roleId, error.message));
    }
  }
  const port = parentPort!;
  async function dispatchCommand(command: WireCommandEnvelope, caller: AuthenticatedCaller) {
    const registered = control.forCaller(caller);
    switch (command.method) {
      case privateMethod: {
        const { key, writer: target, action, value } = command.params as { key: string; writer: WriterIdentity; action: string; value: any };
        if (!runtimeKey || key !== runtimeKey || !isDeepStrictEqual(identity, target)) throw localFailure('ACCESS_DENIED');
        let result: Record<string, unknown> = {};
        switch (action) {
          case 'treeControlReceipt':
            commit('execution.treeControlReceipt', tx => recordTreeControl(tx, value));
            break;
          case 'registerMerge':
            result = buildCommit('runtime.registerMerge', tx => {
              const prior = tx.readRow({ domain: 'runtime.buildStatus', id: value.actionId })?.value.status as UpdateStatus | undefined;
              if (prior && prior.stage !== 'building') return {};
              const registration = registerMergedUpdate(tx, value.actionId, value.updateId, value.sourceRepository);
              if (!registration) return {};
              if (registration.changes.rows?.length) tx.apply(registration.changes);
              const status: UpdateStatus = prior ?? { instance: options.instance, updateId: registration.ticket.updateId, stage: 'building' };
              if (!prior) saveBuildStatus(tx, value.actionId, status);
              return { ticket: registration.ticket, status };
            });
            break;
          case 'baselineMutation':
            result = buildCommit('runtime.baseline', tx => applyBaselineMutation(tx, value));
            break;
          case 'configurationBytes':
            result = buildCommit('runtime.baselineConfiguration', tx => {
              const contents = configurationBytes(tx, options, value);
              if (contents === undefined) throw new Error('Missing managed configuration version ' + JSON.stringify(value));
              return { contents };
            });
            break;
          case 'publishCandidate':
            result = buildCommit('runtime.publishCandidate', tx => {
              const state = tx.readRow({ domain: 'runtime.buildStatus', id: value.actionId })?.value.status as UpdateStatus | undefined;
              if (state?.updateId !== value.updateId || state?.stage === 'failed') throw new Error('Candidate build is not in progress');
              const ref = { domain: 'runtime.build', id: value.updateId };
              const prior = tx.readRow(ref);
              if (!prior) tx.apply({ rows: [{ ref, expectedVersion: 0, next: { version: 1, value: value.signed } }] });
              else if (!isDeepStrictEqual(prior.value, value.signed)) throw new Error('Conflicting candidate for update');
              else if (state?.stage === 'staged') return { status: state };
              return saveBuildStatus(tx, value.actionId, { instance: options.instance, updateId: value.updateId,
                stage: 'staged', candidate: value.signed.manifest.build });
            });
            break;
          case 'buildFailed':
            result = buildCommit('runtime.buildFailed', tx => {
              const { actionId, updateId, reason } = value;
              const prior = tx.readRow({ domain: 'runtime.buildStatus', id: actionId })?.value.status as UpdateStatus | undefined;
              if (prior && prior.stage !== 'building') return { status: prior };
              const action = tx.readRow({ domain: 'approvals.action', id: actionId })!.value as ManagedAction;
              failureNotice(tx, mail, actor, updateId, action.binding.mailbox.role, JSON.stringify(['runtime.buildFailed', updateId]), `更新 ${updateId} 的${reason}`);
              return saveBuildStatus(tx, actionId, { instance: options.instance, updateId, stage: 'failed', reason });
            });
            setImmediate(schedule);
            break;
          case 'prepared': bound.prepared(value); break;
          case 'handoff': {
            cut.proxyWatermarks = value.positions;
            const before = { active, relinquished };
            active = false;
            relinquished = true;
            try { result = await bound.control.handoff(handoffWithSource(root, value.request)); }
            catch (error) { ({ active, relinquished } = before); throw error; }
            collection.stop();
            break;
          }
          case 'acquire': result = await bound.control.acquire(value); break;
          case 'activate':
            result = await bound.control.activate(value);
            active = true;
            collection.start();
            setImmediate(recover);
            break;
          case 'ready': break;
          case 'recordRollback':
            commit('runtime.rollback', tx => recordRollbackCommand(tx, value.updateId, value.source));
            break;
          case 'run': setImmediate(recover); break;
          case 'notifyFailure': {
            const { observation, initiatingRoleId } = value as { observation: UpdateObservation; initiatingRoleId: string };
            const itemId = JSON.stringify(['runtime.failed', observation.updateId, observation.writer.writerEpoch]);
            const role = { ...company, roleId: initiatingRoleId };
            const action = value.beforeHandoff ? '当前写者继续运行。' : '守护程序已退回上一健康版本。';
            const body = `${action}更新 ${observation.updateId} 失败：${observation.reason}`;
            commit('runtime.failureNotice', tx => failureNotice(tx, mail, actor, observation.updateId, role, itemId, body));
            setImmediate(schedule);
            break;
          }
          case 'probe': commit('execution.health', () => {}); break;
          case 'markUnconfirmed': {
            const { round, reason } = value as { round: MailIntent['round']; reason: string };
            commit('execution.unconfirmed', tx => markUnconfirmed(tx, { attemptId: round.attemptId, reason, hostLost: true }));
            if (liveControls.get(round.role.roleId)?.attemptId === round.attemptId) liveControls.delete(round.role.roleId);
            setImmediate(schedule);
            break;
          }
          case 'reconnectRounds':
            result = { rounds: db.prepare(`SELECT send.id, send.value_json -> '$.identity.tree' AS tree
              FROM current_rows holder JOIN current_rows send ON send.domain='execution.send'
                AND send.id=holder.value_json->>'$.attemptId'
              WHERE holder.domain='occupancy.current' AND holder.value_json->>'$.sessionId' IS NOT NULL
                AND send.value_json->>'$.identity.agent.pid' IS NOT NULL`).all()
              .map(row => ({ id: String(row.id), tree: JSON.parse(String(row.tree)) })) };
            break;
          case 'beginReconnect':
            result = commit('execution.beginReconnect', tx => beginRoundReconnect(tx, value.attemptId, identity.engineLaunchId));
            break;
          case 'reconnectCheckpoint': {
            const { round } = commit('execution.confirmReconnect', tx => confirmRoundReconnect(tx, value.attemptId,
              value.link, value.identity, value.checkpoint));
            result = { handshake: driverHandshakeAck };
            if (value.checkpoint.liveRound) liveControls.set(round.role.roleId,
              controlForRound(round, value.identity.tree, value.link));
            break;
          }
          case 'checkpoint': {
            const resumed = commit('execution.reattach', tx => resumeCheckpoint(tx, identity, value.link,
              value.challenge, value.checkpoint, value.proxy));
            if (resumed.liveRound) {
              const round = resumed.liveRound.target.round;
              liveControls.set(round.role.roleId, controlForRound(round, value.proxy.tree, value.link));
            }
            result = { ...resumed, handshake: driverHandshakeAck };
            break;
          }
          case 'archive':
            result = commit('execution.archive', tx => registerSegment(tx, value));
            break;
          case 'mcp': {
            const { request, digest, link } = value;
            const session = sessions.authenticate(digest, link.peer);
            result = await createSessionServer(tools, sessions, link).forward(request, session);
            break;
          }
          case 'reconnectReport':
          case 'report': {
            const { report, tree, link } = value;
            const budget = budgetFor(executionConfig(root));
            result = commit('execution.report', tx => {
              if (action === 'reconnectReport') requireReconnectedReport(tx, value.attemptId, link, tree, report);
              if (report.kind === 'driver.controlResponse') return ingestControlResponse(db, tx, budget, link, tree, value.attemptId, report);
              return reportWithApprovals(db, tx, budget, link, tree, report);
            });
            committed.postMessage(result);
            const round = report.target?.round;
            if (round && report.kind === 'driver.roundOpened') liveControls.set(round.role.roleId, controlForRound(round, tree, link));
            const controls = round && liveControls.get(round.role.roleId);
            if (controls && controls.attemptId === round.attemptId) {
              if (report.kind === 'driver.terminal') liveControls.delete(round.role.roleId);
              else if (['driver.roundOpened', 'driver.cancelReady', 'driver.toolResult'].includes(report.kind)) controls.drive();
            }
            if (report.kind === 'driver.terminal') setImmediate(schedule);
            break;
          }
          case 'managedTool': {
            const source: ManagedToolSource = value.source;
            const { actionId } = source.binding;
            const executor = managedToolCaller({ source: options.instance, principal: 'role',
              subjectId: source.round.role.roleId, sourceGeneration: source.round.occupancyGeneration }, approvalIdFor(actionId), source.binding);
            const ledger = createManagedToolLedger(writer, company, executor, (tx, id) => originalTool(tx, source, id),
              Date.now, (tx, { binding, parameters }) => {
                if (binding.request.kind !== 'session') return;
                const original = binding.originalAction;
                put(tx, { domain: 'execution.finalEvidence', id: original.sourceId }, { ...original, kind: 'action',
                  ...originalOwnership(company.companyId, binding), conversationId: binding.mailbox.conversationId, occurredAtMs: Date.now(),
                  body: JSON.stringify({ request: binding.request, operation: binding.operation, target: binding.target, parameters }) });
                put(tx, { domain: 'memory.roundSource', id: original.sourceId }, { ...original });
              });
            if (value.method === 'record') {
              if (value.result.actionId !== actionId) throw localFailure('INVALID_ARGUMENT');
              result = await ledger.record(value.result);
            } else if (value.method === 'status') result = commit('managedTool.status', tx =>
              readApprovalCard(tx, { actionId }, executor, lookupTool(source)), executor);
            else if (value.method === 'checkRelease') result = commit('managedTool.checkRelease', tx => {
              const binding = recheckManagedApproval(tx, approvalIdFor(actionId), lookupTool(source));
              return 'state' in binding ? { reason: binding.reason } : {};
            }, executor);
            else if (value.method === 'closed') {
              commit('managedTool.closed', tx => {
                const ref = approvalRef(approvalIdFor(actionId));
                if (tx.readRow(ref)) tx.apply(refreshManagedApproval(tx, ref.id, () => undefined));
              }, executor);
            }
            else if (value.method === 'admit' || value.method === 'prior') {
              result = await managedToolAdmission(db, ledger, value.method, source, value.beforeWait,
                () => observeTool(options, company, actionId, true), () => {
                  // A rule on Bash itself also covers a literal git/gh command. Bind the
                  // resolved operation (including the remote head) to that single decision.
                  const raw = source.vendorTool;
                  if (raw && raw.operation !== source.observed.operation) {
                    commit('managedTool.vendorRule', tx => {
                      if (tx.readRow(approvalRef(approvalIdFor(actionId))) ||
                        !rules(tx).rules.some(rule => matchesRule(rule, raw.operation, source.observed.target, raw.parameters))) return;
                      const request = { protocolMajor: 1, commandId: randomUUID(), method: 'approvals.request', target: company,
                        params: { actionId, ...source.observed } };
                      const change = requestApprovalHandler(lookupTool(source)).decide(tx, request, executor);
                      if ('error' in change) throw change;
                      if (change.changes) tx.apply(change.changes);
                    }, executor);
                  }
                });
            } else throw localFailure('INVALID_ARGUMENT');
            committed.postMessage(watermark(db));
            break;
          }
          default: throw localFailure('INVALID_ARGUMENT');
        }
        return { status: 'applied' as const, commandId: command.commandId, commitSequence: watermark(db), result };
      }
      case 'session.command':
        return callCli(cliTools, sessions, String(command.params.secret), caller.source, options.instance,
          command.params.command as WireCommandEnvelope);
      case 'owner.challenge': return issueOwnerChallenge(writer, command as OwnerCommand<'owner.challenge'>, caller, registered);
      case 'privacy.setGrant': {
        const receipt = executeSetGrant(writer, command as OwnerCommand<'privacy.setGrant'>, caller, registered);
        if (!('error' in receipt)) decisionsChanged();
        return receipt;
      }
      case 'approvals.setRules': {
        const receipt = executeApprovalOwnerChange(writer, command as WorkRequest<'approvals.setRules'>, caller, registered, lookupTool());
        if (!('error' in receipt)) decisionsChanged();
        return receipt;
      }
      case 'approvals.approve':
      case 'approvals.reject': {
        const request = command as WorkRequest<'approvals.approve' | 'approvals.reject'>;
        const row = db.prepare("SELECT value_json->>'$.binding.target.baseSha' AS base FROM current_rows WHERE domain='approvals.action' AND id=?")
          .get(request.params.actionId);
        let source: ManagedToolSource | null;
        try { source = await observeTool(options, company, request.params.actionId, typeof row?.base === 'string',
          command.method === 'approvals.reject' ? 'last' : 'fresh'); }
        catch (error) { return { commandId: request.commandId, status: 'failed', error: observationError(error, request.commandId) }; }
        const receipt = executeApprovalOwnerChange(writer, request, caller, registered, lookupTool(source));
        decisionsChanged(request.params.actionId);
        if (!('error' in receipt)) {
          committed.postMessage(receipt.commitSequence);
          if (command.method === 'approvals.reject') setImmediate(schedule);
        }
        return receipt;
      }
      case 'budget.setLimit': {
        const request = command as OwnerCommand<'budget.setLimit'>;
        const receipt = executeOwnerChange(writer, command, caller, registered, limitTarget(request.params.limit.scope),
          (tx, decision) => budgetFor(executionConfig(root)).setLimit(tx, request.params.limit, decision));
        if (!('error' in receipt)) setImmediate(schedule);
        return receipt;
      }
      case 'organization.create': return execute(writer, command, caller, mail(command.method));
      default: return perform(command, caller);
    }
  }
  port.on('message', async (message: { id: number; input: { command: WireCommandEnvelope; caller: AuthenticatedCaller } } | null) => {
    if (message === null) {
      closing = true;
      for (const socket of sockets) socket.destroy();
      await Promise.allSettled(effects.values());
      await collection.close();
      await reader.close();
      committed.close();
      db.close();
      port.close();
      return;
    }
    const { command, caller } = message.input;
    try { port.postMessage({ id: message.id, result: await dispatchCommand(command, caller) }); }
    catch (error) { port.postMessage({ id: message.id, error: failure(error, command.commandId) }); }
  });
  function recover() {
    if (closing || !active) return;
    for (const controls of liveControls.values()) controls.drive();
    const unsent = db.prepare(`SELECT intent.value_json FROM outbox action
      JOIN current_rows intent ON intent.domain='execution.mailIntent' AND intent.id=action.payload_json->>'$.attemptId'
      JOIN current_rows attempt ON attempt.domain='occupancy.attempt' AND attempt.id=intent.id
      WHERE action.kind='execution.openRound' AND attempt.value_json->>'$.inputState'='intentRecorded'
      AND attempt.value_json->>'$.state'='starting'`).all();
    for (const row of unsent) {
      const intent = JSON.parse(String(row.value_json)) as MailIntent;
      void wake(intent.round.role, intent).catch(error => console.error('Mail intent', intent.round.attemptId, error.message));
    }
    schedule();
  }
  if (!previous && !candidate && !options.initial?.some(c => c.companyId === company.companyId)) setImmediate(recover);
}

if (!isMainThread && workerData.finalReader) serveFinalReader(workerData);
else if (!isMainThread && workerData.runtimeControl) serveRuntimeControl(workerData.endpoint, workerData.key, workerData.toolPath);
else if (!isMainThread) companyWriter(workerData.options, workerData.company);
else {
  if (!process.send) throw new Error('Engine requires supervisor registration');
  const [options] = await once(process, 'message') as [Start];
  if (!process.argv.includes('--instance=' + options.instance.instanceId) || options.endpoint.instanceId !== options.instance.instanceId ||
      [process.env.RAWDESK_INSTANCE_ID, process.env.RAWDESK_INSTANCE].some(id => id !== undefined && id !== options.instance.instanceId) ||
      (process.env.RAWDESK_INSTANCE_ROOT !== undefined && (!existsSync(process.env.RAWDESK_INSTANCE_ROOT) ||
       !existsSync(options.endpoint.instanceRoot) || realpathSync.native(process.env.RAWDESK_INSTANCE_ROOT) !== realpathSync.native(options.endpoint.instanceRoot))) ||
      basename(process.cwd()) !== options.buildId)
    throw localFailure('INSTANCE_MISMATCH');
  const abandoned = () => process.exit(1);
  process.once('disconnect', abandoned);
  if (!process.connected) abandoned();
  if (options.prepare) {
    const p = options.prepare;
    await prepareCandidate({ instance: options.instance, engineLaunchId: options.launch, buildId: basename(process.cwd()) }, {
      ...p, instanceRoot: options.endpoint.instanceRoot,
      database: { path: companyFile(options, p.previousWriter.company.companyId), company: p.previousWriter.company },
      verifyInstalled: async () => p.signed,
      probe: (_copy, registration) => engineAt(options.endpoint, registration.engineLaunchId).query({
        method: 'runtime.status', protocolMajor: 1, commandId: randomUUID(), target: options.instance, params: {},
      }),
      async recordPrepared(_writer, prepared) {
        const reply = once(process, 'message');
        process.send!({ prepared });
        const [ack] = await reply;
        if (ack?.prepared !== prepared.nextEngineLaunchId) {
          if (ack?.error && typeof ack.error === 'object') throw ack.error;
          throw new Error(ack?.error ?? 'Preparation was not committed on the original writer');
        }
      },
    }).catch(async error => {
      const preparationError = error instanceof Error && !('code' in error) ? error.message
        : error instanceof Error ? { ...error, message: error.message } : error;
      if (process.connected) await new Promise<void>(done => process.send!({ preparationError }, undefined, undefined, () => done()));
      throw error;
    });
  }
  const publications = new BroadcastChannel(options.launch + '/published');
  publications.onmessage = event => { if (process.connected) process.send!(event.data); };
  const engine = await startEngine(options, assemble(options));
  const stop = () => { publications.close(); void engine.close().then(closeFinalReaders).finally(() => process.exit()); };
  process.off('disconnect', abandoned);
  process.once('disconnect', stop);
  process.once('SIGTERM', stop);
  const companies = [...options.previous, ...(options.initial ?? []).map(company => ({ company, writerEpoch: 1 }))];
  for (const { company, writerEpoch } of companies) {
    const writer = { company, writerEpoch, build: options.build, engineLaunchId: options.launch };
    const receipt = await engineAt(options.endpoint, options.launch).command({ method: privateMethod, protocolMajor: 1,
      commandId: randomUUID(), target: writer.company, params: { key: runtimeKey, writer, action: 'ready' } });
    if ('error' in receipt) throw receipt.error;
  }
  process.send(engine.registration);
}
