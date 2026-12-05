import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { platformLayout, type ActivityEvent, type CompanyAddress, type RequestEnvelope } from '@rawdesk/contracts/base';
import type * as Update from '@rawdesk/contracts/update';
import type { OperationTypes } from '@rawdesk/contracts/update/operations';
import type { AuthenticatedCaller, DomainChanges, TransactionReader } from './ports.js';
import type { WorkRows } from './work-ports.js';

export const defaultRollbackWindow = 3;
export const engineVersion = 1;
export const buildManifestFile = 'build-manifest.json';
export const buildPublicKeyFile = 'build-public-key.x963';

// Paths are relative to the instance. Both programs come from the one selected directory.
export function installedBuildPaths(build: Update.BuildRef, platform: NodeJS.Platform = process.platform) {
  const layout = platformLayout(platform);
  const path = platform === 'win32' ? win32 : posix;
  const directory = layout.versionDirectory(build.buildId, build.artifactDigest);
  return {
    current: layout.instanceFiles.current,
    directory,
    manifest: path.join(directory, buildManifestFile),
    desktop: path.join(directory, layout.versionFiles.desktop),
    updater: path.join(directory, layout.versionFiles.updater),
  };
}

// The supervisor reports the full selected directory name as RuntimeStatus.buildId.
export function runtimeBuildId(build: Update.BuildRef, platform: NodeJS.Platform = process.platform): string {
  const directory = platformLayout(platform).versionDirectory(build.buildId, build.artifactDigest);
  return (platform === 'win32' ? win32 : posix).basename(directory);
}

// Instance-relative paths shared by the snapshot writer and the native updater.
// Each BaselineReference.ref is a files/... path relative to directory.
export function baselinePaths(updateId: string) {
  const key = createHash('sha256').update(updateId, 'utf8').digest('hex');
  const directory = 'baselines/' + key;
  return { directory, database: directory + '/company.sqlite' };
}

// Company-owned rows. The supervisor persists VersionSelection and UpdateObservation
// at the instance, independently of this database.
export interface UpdateRows {
  'runtime.updateTicket': Update.UpdateTicket;     // consumptionId, unique updateId
  'runtime.baseline': Update.SignedBaseline;       // updateId, first verified publication
  'runtime.build': Update.SignedBuild;             // updateId, signed update build
  'runtime.handoff': Update.HandoffTicket;         // ticketId
  'runtime.writer': Update.WriterIdentity;         // current
  'runtime.activation': Update.Activation;         // JSON.stringify([updateId, writerEpoch])
}

function approvalRow<K extends 'approvals.action' | 'approvals.consumption' | 'approvals.result'>(
  tx: TransactionReader, domain: K, id: string,
): WorkRows[K] {
  const row = tx.readRow({ domain, id });
  if (!row) throw new Error('Missing ' + domain + '/' + id);
  return row.value as WorkRows[K];
}

// Called inside the company writer transaction on a confirmed merge notification.
// sourceRepository comes from the verified manifest of the running build. Business
// merges keep their own action receipt and produce no self-update.
export function registerMergedUpdate(
  tx: TransactionReader, actionId: string, newUpdateId: string, sourceRepository: Update.BuildManifest['sourceRepository'],
): { ticket: Update.UpdateTicket; changes: DomainChanges } | undefined {
  const action = approvalRow(tx, 'approvals.action', actionId);
  const target = action.binding.target;
  if (target.kind !== 'pullRequestMerge') throw new Error('Expected an approved PR merge target');
  const branch = tx.readRow({ domain: 'approvals.mergeBranch', id: actionId });
  if (target.pullRequest.repository !== sourceRepository || target.targetBranch !== branch?.value.defaultBranch) return undefined;

  const result = approvalRow(tx, 'approvals.result', actionId);
  if (result.state !== 'confirmed' || !result.consumptionId || !result.evidenceRef ||
      !result.resultCommit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(result.resultCommit)) {
    throw new Error('A confirmed remote merge result is required');
  }
  const ref = { domain: 'runtime.updateTicket', id: result.consumptionId };
  const registered = tx.readRow(ref);
  if (registered) {
    const ticket = registered.value as Update.UpdateTicket;
    if (ticket.mergeReceipt.actionId !== actionId || ticket.mergeReceipt.resultCommit !== result.resultCommit) {
      throw new Error('Consumed merge disagrees with the registered update');
    }
    return { ticket, changes: {} };
  }

  const consumption = approvalRow(tx, 'approvals.consumption', result.consumptionId);
  if (consumption.actionId !== actionId) {
    throw new Error('Merge evidence does not match the consumed action');
  }
  const ticket: Update.UpdateTicket = {
    updateId: newUpdateId, company: tx.company, target, bindingDigest: action.bindingDigest,
    consumption, mergeReceipt: { ...result, state: 'confirmed', consumptionId: result.consumptionId,
      evidenceRef: result.evidenceRef, resultCommit: result.resultCommit },
  };
  return { ticket, changes: { rows: [{ ref, expectedVersion: 0, next: { version: 1, value: ticket } }] } };
}

// Native updater boundary. It resolves the registered ticket and checks the snapshot and
// referenced bytes itself. The engine can request this manifest signature and verify it.
export interface UpdaterPort {
  signBaseline(manifest: Update.BaselineManifest): Promise<Update.SignedBaseline>;
  buildCandidate(ticket: Update.UpdateTicket, baseline: Update.SignedBaseline): Promise<Update.SignedBuild>;
}

// The supervisor persists its selection after the acquired receipt and before activate.
// On a lost reply it reads the company record by the original update ID.
export interface ActivationPort {
  handoff(request: Pick<Update.HandoffTicket, 'updateId' | 'previousWriter' | 'nextBuild' | 'nextEngineLaunchId'> &
    { rollbackCommands?: { key: string; commandId: string }[] }):
    Promise<Update.HandoffTicket>;
  acquire(ticket: Update.HandoffTicket): Promise<Update.WriterAcquired>;
  activate(selection: Update.VersionSelection): Promise<Update.Activation>;
  readExecution(company: CompanyAddress, updateId: string): Promise<Update.ExecutionState>;
}

export type UpdateRequest<M extends keyof OperationTypes> =
  RequestEnvelope<M, OperationTypes[M]['target'], OperationTypes[M]['params']>;

export interface SupervisorUpdatePort {
  status(request: UpdateRequest<'runtime.updateStatus'>, caller: AuthenticatedCaller): Promise<Update.UpdateStatus>;
  rollback(request: UpdateRequest<'runtime.rollback'>, caller: AuthenticatedCaller): Promise<Update.UpdateStatus>;
}

// Event projections use this before display and pass through the complete stored
// event, including additive fields, when its kind is unknown to this build.
export function viewStoredEvent<T extends Pick<ActivityEvent, 'kind'>>(event: T, knownKinds: ReadonlySet<string>) {
  return { state: knownKinds.has(event.kind) ? 'known' as const : 'unknown' as const, event };
}

// The outbox executor resolves each pending action here before dispatch.
// An unknown action stays on disk for a newer handler or manual review.
export function resolvePendingAction<T extends { kind: string }, Handler>(
  action: T, handlers: ReadonlyMap<string, Handler>,
) {
  const handler = handlers.get(action.kind);
  if (handler === undefined) return { state: 'awaitingNewerVersionOrReview' as const, action };
  return { state: 'ready' as const, action, handler };
}
