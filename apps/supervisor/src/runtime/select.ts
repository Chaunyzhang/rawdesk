import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { platformLayout } from '@rawdesk/contracts/base';
import type {
  Activation, BuildRef, WorldAddress, ExecutionState, HandoffTicket, InstanceAddress, RuntimeStatus, SignedBuild,
  UpdateObservation, UpdateStatus, VersionSelection, WriterAcquired, WriterIdentity,
} from '@rawdesk/contracts/update';
import { replaceFile } from '@rawdesk/process-platform/files';
import { selectDirectory, selectedDirectory, versionDirectory } from './launcher.js';

type HandoffRequest = Pick<HandoffTicket, 'updateId' | 'previousWriter' | 'nextBuild' | 'nextEngineLaunchId'>;

// Structural consumer of Task-26 ActivationPort. The world engine owns every
// transaction. Acquiring or reading the writer always uses its live world DB.
export interface ActivationPort {
  handoff(request: HandoffRequest): Promise<HandoffTicket>;
  acquire(ticket: HandoffTicket): Promise<WriterAcquired>;
  activate(selection: VersionSelection): Promise<Activation>;
  readExecution(world: WorldAddress, updateId: string): Promise<ExecutionState>;
}

export type Cut = 'prepared' | 'handedOff' | 'acquired' | 'selectionRecorded' | 'pointerSelected' | 'activationCommitted' | 'activationReplyLost';
export interface RuntimePorts {
  activation: ActivationPort;
  verify(build: BuildRef): Promise<SignedBuild>;
  registerWriter(writer: WriterIdentity): Promise<void>;
  recordRollback(writer: WriterIdentity, updateId: string, source: { key: string; commandId: string }): Promise<void>;
  running(): Promise<RuntimeStatus | undefined>;
  readBuildStatus?(updateId?: string): Promise<{ status: UpdateStatus; updatedAtMs: number } | undefined>;
  activated(status: UpdateStatus, directory: string): Promise<void>;
  // Resolve only after this fresh launch's runtime.prepared transaction on
  // the incumbent world writer has committed (bindRuntimeWriter.prepared).
  prepareRollback(target: { updateId: string; writer: WriterIdentity; build: BuildRef; engineLaunchId: string;
    database: string; versionRoot: string }): Promise<HandoffRequest>;
  // A bounded check of the process, writer thread, database R/W and local RPC.
  probe(writer: WriterIdentity): Promise<void | { reason: string; crashRef?: string }>;
  // Commit an owner item and a message to the initiating role under this update/epoch.
  notifyFailure(observation: UpdateObservation, initiatingRoleId: string): Promise<void>;
  cut?(boundary: Cut): Promise<void>;
}

export interface Attempt {
  previousWriter: WriterIdentity;
  nextBuild: BuildRef;
  nextEngineLaunchId: string;
  ticket?: HandoffTicket;
}
export interface UpdateRecord {
  updateId: string;
  candidate: BuildRef;
  healthy: BuildRef;
  initiatingRoleId: string;
  attempt: Attempt;
  selection?: VersionSelection;
  rollbackReason?: string;
  rollbackActivationPending?: true;
  // Evidence for reconciliation only. Task-29 authorizes activation solely
  // from selection, which is removed in the same write as the rollback decision.
  rollbackCut?: { attempt: Omit<Attempt, 'ticket'>; revoked?: VersionSelection };
  observation?: UpdateObservation;
  failure?: UpdateObservation;
  failureDelivered?: boolean;
}
export interface Journal {
  // The last entry owns the instance pointer. Older entries remain queryable.
  updates: UpdateRecord[];
  rejected?: { candidate: BuildRef; observation: UpdateObservation; initiatingRoleId: string; delivered?: boolean }[];
  commands: { key: string; requested?: string; updateId: string; result?: UpdateStatus; eventRecorded?: boolean; failedEventBuilds?: BuildRef[] }[];
}

export async function readJournal(root: string): Promise<Journal> {
  try { return JSON.parse(await readFile(join(root, 'supervisor-updates.json'), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { updates: [], commands: [] };
    throw error;
  }
}

// The fixed launcher's exclusive supervisor lock and the supervisor's single
// mutation queue serialize replacement. Readers see one complete generation.
export async function saveJournal(root: string, journal: Journal, options?: { testSkipSync?: boolean }) {
  const skipSync = Boolean(options?.testSkipSync);
  const file = join(root, 'supervisor-updates.json');
  const temp = file + '.' + randomUUID();
  const fd = await open(temp, 'wx', 0o600);
  try {
    try { await fd.writeFile(JSON.stringify(journal)); if (!skipSync) await fd.sync(); }
    finally { await fd.close(); }
    await (skipSync ? rename(temp, file) : replaceFile(temp, file));
  } finally { await rm(temp, { force: true }); }
}

export async function readExecution(port: ActivationPort, record: UpdateRecord) {
  const world = record.attempt.previousWriter.world;
  const state = await port.readExecution(world, record.updateId);
  if (state.updateId !== record.updateId || !same(state.writer.world, world) ||
      (state.activation && (state.activation.updateId !== record.updateId ||
        !same(state.activation.writer.world, world) || state.activation.writer.writerEpoch > state.writer.writerEpoch))) {
    throw new Error('World execution evidence differs from the update');
  }
  return state;
}

// The committed activation retains the original launch when the same build restarts.
export function sameWriterEpoch(a: WriterIdentity, b: WriterIdentity) {
  return same(a.world, b.world) && same(a.build, b.build) && a.writerEpoch === b.writerEpoch;
}

export function isActivated(selection: VersionSelection | undefined, state: ExecutionState) {
  return selection !== undefined && selection.updateId === state.updateId &&
    same(selection.writer, state.activation?.writer) && sameWriterEpoch(selection.writer, state.writer);
}

export function matchesAttempt(writer: WriterIdentity, attempt: Attempt) {
  return same(writer.world, attempt.previousWriter.world) && same(writer.build, attempt.nextBuild) &&
    writer.engineLaunchId === attempt.nextEngineLaunchId && writer.writerEpoch > attempt.previousWriter.writerEpoch;
}

export function liveDatabase(root: string, world: WorldAddress) {
  return platformLayout().worldDatabase(root, world.worldId);
}

export async function updateStatus(root: string, instance: InstanceAddress, ports: RuntimePorts, record?: UpdateRecord):
Promise<UpdateStatus> {
  const running = await ports.running().catch(() => undefined);
  if (running && !same(running.instance, instance)) throw new Error('Running engine instance differs');
  const base = { instance, ...(running && { running }) };
  if (!record) return { ...base, stage: 'idle' };
  const { updateId, candidate, selection } = record;
  const observation = record.failure && record.observation?.outcome !== 'rolledBack' ? record.failure : record.observation;
  const { ticket } = record.attempt;
  const status: UpdateStatus = { ...base, updateId, candidate, stage: ticket ? 'handedOff' : 'prepared',
    ...(selection && { selection, stage: 'selected' }), ...(observation && { observation }),
    ...(observation?.outcome === 'failed' && { stage: 'failed', reason: observation.reason! }) };
  let state: ExecutionState;
  try { state = await readExecution(ports.activation, record); }
  catch (error) { return { ...status, reason: String(error) }; }
  status.writer = state.writer;
  if (state.activation) status.activation = state.activation;
  if (isActivated(selection, state) &&
      await selectedDirectory(root) === versionDirectory(state.writer.build)) {
    status.stage = 'activated';
    if (observation && sameWriterEpoch(observation.writer, state.writer)) {
      status.stage = observation.outcome;
      if (observation.reason) status.reason = observation.reason;
    }
  } else if (selection && !status.reason) status.reason = 'Reconciling selection with current writer, activation and version pointer';
  if (record.failure && !status.reason) status.reason = record.failure.reason!;
  return status;
}

export class HandoffTimeout extends Error {
  constructor() { super('Writer handoff timed out'); }
}
async function beforeDeadline<T>(expires: number, call: () => Promise<T>): Promise<T> {
  const remaining = expires - Date.now();
  if (remaining <= 0) throw new HandoffTimeout();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([call(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new HandoffTimeout()), remaining);
    })]);
  } catch (error) {
    // The writer can reject an expired ticket before Node dispatches its timer.
    if (Date.now() >= expires) throw new HandoffTimeout();
    throw error;
  } finally { clearTimeout(timer); }
}

// Called with the instance mutation queue held. A resumed attempt always reads
// the original update before crossing the next durable boundary.
export async function selectWriter(root: string, journal: Journal, record: UpdateRecord,
  ports: RuntimePorts, timeoutMs: number, options?: { testSkipSync?: boolean }) {
  const { attempt, updateId } = record;
  const { previousWriter, nextBuild, nextEngineLaunchId } = attempt;
  const savedSelection = record.selection?.writer.engineLaunchId === nextEngineLaunchId ? record.selection : undefined;
  const save = () => saveJournal(root, journal, options);
  let state = await readExecution(ports.activation, record);
  if (isActivated(savedSelection, state)) {
    if (await selectedDirectory(root) !== versionDirectory(nextBuild)) throw new Error('Activated version pointer differs');
    await ports.registerWriter(state.writer);
    return;
  }
  if (!matchesAttempt(state.writer, attempt)) {
    if (savedSelection || !same(state.writer, previousWriter)) throw new Error('Writer changed during handoff');
    if (!attempt.ticket) {
      const request = { updateId, previousWriter, nextBuild, nextEngineLaunchId };
      const ticket = await beforeDeadline(Date.now() + timeoutMs, () => ports.activation.handoff(request));
      if (ticket.updateId !== updateId || !same(ticket.previousWriter, previousWriter) ||
          !same(ticket.nextBuild, nextBuild) || ticket.nextEngineLaunchId !== nextEngineLaunchId) {
        throw new Error('Handoff ticket does not match prepared launch');
      }
      attempt.ticket = ticket;
      delete record.rollbackCut;
      await save();
      await ports.cut?.('handedOff');
    }
    const ticket = attempt.ticket;
    const acquired = await beforeDeadline(ticket.expiresAtMs, () => ports.activation.acquire(ticket));
    if (acquired.updateId !== updateId || acquired.ticketId !== ticket.ticketId || !matchesAttempt(acquired.writer, attempt)) {
      throw new Error('Acquired receipt does not match handoff');
    }
    await ports.cut?.('acquired');
    state = await readExecution(ports.activation, record);
    if (!same(state.writer, acquired.writer)) throw new Error('Acquired writer is no longer current');
  }
  const selection: VersionSelection = { updateId, previousHealthyBuild: record.healthy, writer: state.writer };
  if (savedSelection && !same(selection, savedSelection)) throw new Error('Stored selection differs from writer');
  if (state.activation && !same(state.activation.writer, state.writer) &&
      state.activation.writer.writerEpoch >= state.writer.writerEpoch) throw new Error('Conflicting activation for selected epoch');
  const current = await selectedDirectory(root);
  if (current !== versionDirectory(nextBuild) && current !== versionDirectory(previousWriter.build) &&
      current !== versionDirectory(record.healthy) && !(record.rollbackReason && current === versionDirectory(record.candidate))) {
    throw new Error('Unexpected instance version pointer');
  }
  await ports.registerWriter(state.writer);
  if (!savedSelection) {
    record.selection = selection;
    await save();
    await ports.cut?.('selectionRecorded');
  }
  if (current !== versionDirectory(nextBuild)) {
    await selectDirectory(root, nextBuild, options);
    await ports.cut?.('pointerSelected');
  }
  if (!same(state.activation?.writer, selection.writer)) {
    if (!attempt.ticket) throw new Error('Missing handoff ticket for activation');
    try {
      const activation = await beforeDeadline(attempt.ticket.expiresAtMs, () => ports.activation.activate(selection));
      if (activation.updateId !== updateId || !same(activation.writer, selection.writer)) {
        throw new Error('Mismatched activation reply');
      }
    } catch (error) {
      // A missing reply is ambiguous. Never repeat activate to discover its outcome.
      await ports.cut?.('activationReplyLost');
      const committed = await readExecution(ports.activation, record);
      if (!isActivated(selection, committed)) throw error;
    }
    await ports.cut?.('activationCommitted');
  }
}
