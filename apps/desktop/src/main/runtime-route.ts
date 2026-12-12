import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { app } from 'electron';
import {
  macOSLayout,
  type CommandError, type WorldAddress, type ErrorCode, type FailedReceipt, type InstanceAddress, type Receipt,
  type RequestEnvelope, type Retry, type RoleAddress, type SentMessage,
} from '@rawdesk/contracts/base';
import type { BuildRef, UpdateLookup, UpdateStatus, VersionSelection, WriterIdentity } from '@rawdesk/contracts/update';
import type { OperationTypes as UpdateOperationTypes } from '@rawdesk/contracts/update/operations';
import type { Draft, Outcome } from '../preload/mail.js';
import { protocolMajor, type DesktopInstance, type Shell } from './shell.js';

// The only channels for build status, rollback and carrying the open desk across a desktop switch.
export const runtimeChannels = {
  status: 'runtime:status',
  rollback: 'runtime:rollback',
  remember: 'runtime:remember',
  resume: 'runtime:resume',
} as const;

export type UpdateEnvelope<M extends keyof UpdateOperationTypes> =
  RequestEnvelope<M, UpdateOperationTypes[M]['target'], UpdateOperationTypes[M]['params']>;

// This instance's supervisor. It answers while the engine is offline. A failed request rejects with
// `{ error: CommandError }`; an unknown outcome resolves as needsReconciliation; any other rejection
// means the request was lost.
export interface SupervisorClient {
  readonly instance: InstanceAddress;
  query(request: UpdateEnvelope<'runtime.updateStatus'>): Promise<UpdateStatus>;
  command(request: UpdateEnvelope<'runtime.rollback'>): Promise<Receipt<UpdateStatus>>;
}

export type ConnectSupervisor = (endpoint: Pick<DesktopInstance, 'instanceId' | 'instanceRoot'>) => Promise<SupervisorClient>;

// What the owner had open. Draft ids stay the same, so resending an unsettled message repeats its command.
export interface DeskResume {
  chat?: {
    role: RoleAddress;
    // Task-4 ChatState.watermark: the highest commit the chat had shown.
    watermark: number;
    draft: Omit<Draft, 'recipient'>;
    lastReceipt?: Receipt<SentMessage>;
  };
  item?: { company: WorldAddress; itemId: string };
  // A rollback without a committed receipt keeps its command id.
  rollback?: { commandId: string; params: UpdateLookup };
}

// Written by the desktop that quit for a switch, read once by the desktop the supervisor starts.
export interface SavedDesk {
  instanceId: string;
  // Version directory of the desktop that saved it.
  from: string;
  // The supervisor selection the company database had activated.
  selection: VersionSelection;
  desk: DeskResume;
}

export interface RuntimeView {
  // Version directory this desktop runs from, in the form of base.RuntimeStatus.buildId.
  // Absent when it does not run from this instance's versions, as in development.
  desktopBuild?: string;
  status: Outcome<UpdateStatus>;
}

export const resumeFile = (instance: Pick<DesktopInstance, 'userData'>) => join(instance.userData, 'resume.json');

export const buildName = (build: BuildRef) => basename(macOSLayout.versionDirectory(build.buildId, build.artifactDigest));

// Resolves symbolic links such as /var → /private/var or <instanceRoot>/current. A path that does not
// exist yet keeps its missing tail below the nearest existing parent.
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const parent = dirname(path);
    if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === path) return resolve(path);
    return join(canonical(parent), basename(path));
  }
}

// <instanceRoot>/versions/<build>-<digest>/RawDesk.app/… names the build this desktop was loaded from.
export function loadedBuild(executable: string, instanceRoot: string): string | undefined {
  // The parent that macOSLayout puts every version directory under.
  const versions = join(canonical(instanceRoot), dirname(macOSLayout.versionDirectory('build', 'digest'))) + sep;
  executable = canonical(executable);
  if (!executable.startsWith(versions)) return undefined;
  const [directory, bundle] = executable.slice(versions.length).split(sep);
  return directory && bundle === macOSLayout.versionFiles.desktop ? directory : undefined;
}

const sameBuild = (a: BuildRef, b: BuildRef) => a.buildId === b.buildId && a.artifactDigest === b.artifactDigest;

// Same check as sameWriter in renderer/runtime/Rollback.tsx, which cannot import this file.
const sameWriter = (a: WriterIdentity, b: WriterIdentity) =>
  a.world.worldId === b.world.worldId && a.world.deviceId === b.world.deviceId
  && a.world.instanceId === b.world.instanceId && a.engineLaunchId === b.engineLaunchId
  && a.writerEpoch === b.writerEpoch && sameBuild(a.build, b.build);

const sameInstance = (a: InstanceAddress, b: InstanceAddress) => a.deviceId === b.deviceId && a.instanceId === b.instanceId;

const activeStages: ReadonlySet<UpdateStatus['stage']> = new Set(['activated', 'observing', 'healthy', 'rolledBack']);

// The supervisor's selection, only when this instance's company database activated that same update and writer.
export function activeSelection(status: UpdateStatus): VersionSelection | undefined {
  const { selection, activation } = status;
  if (!activeStages.has(status.stage) || !selection || !activation) return undefined;
  return selection.updateId === activation.updateId && sameWriter(selection.writer, activation.writer)
    && sameInstance(selection.writer.world, status.instance) ? selection : undefined;
}

// A rollback the supervisor has completed for its update is no longer in flight.
const rollbackSettled = (pending: DeskResume['rollback'], status: UpdateStatus) =>
  pending !== undefined && status.stage === 'rolledBack'
  && (pending.params.updateId === undefined || pending.params.updateId === status.updateId);

const localError = (code: ErrorCode, retry: Retry): CommandError =>
  ({ code, retry, location: 'desktop.runtime-route', correlationId: randomUUID() });

const carriedError = (reason: unknown): CommandError | undefined =>
  (reason as { error?: CommandError } | undefined)?.error;

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const staged = `${file}.${process.pid}.tmp`;
  writeFileSync(staged, JSON.stringify(value, null, 2));
  renameSync(staged, file);
}

export interface RuntimeRoute {
  view(): Promise<RuntimeView>;
  rollback(commandId: string, params: UpdateLookup): Promise<Receipt<UpdateStatus>>;
  remember(desk: DeskResume): void;
  resume(): SavedDesk | undefined;
  // Every status the desktop receives passes here, including supervisor notifications.
  observe(status: UpdateStatus): void;
}

export interface RouteOptions {
  executable?: string;
  // Releases this instance's desktop lock and exits. The supervisor starts the selected RawDesk.app.
  quit?: () => void;
}

export function createRuntimeRoute(
  instance: DesktopInstance, connect: ConnectSupervisor,
  { executable = process.execPath, quit = () => { app.releaseSingleInstanceLock(); app.quit(); } }: RouteOptions = {},
): RuntimeRoute {
  const desktopBuild = loadedBuild(executable, instance.instanceRoot);
  let connecting: Promise<SupervisorClient> | undefined;
  let live: SupervisorClient | undefined;
  let desk: DeskResume = {};
  let leaving = false;

  async function client(): Promise<SupervisorClient | CommandError> {
    const attempt = connecting ??= connect({ instanceId: instance.instanceId, instanceRoot: instance.instanceRoot });
    try {
      const connected = await attempt;
      if (connected.instance.instanceId === instance.instanceId) {
        if (connecting === attempt) live = connected;
        return connected;
      }
      if (connecting === attempt) connecting = undefined;
      return localError('INSTANCE_MISMATCH', 'none');
    } catch (reason) {
      if (connecting === attempt) connecting = undefined;
      return carriedError(reason) ?? localError('HOST_OFFLINE', 'sameCommand');
    }
  }

  function forget(local: SupervisorClient) {
    if (live !== local) return;
    live = undefined;
    connecting = undefined;
  }

  // A lost, offline or unknown outcome means the connection may be gone. The next request connects again.
  function failure(local: SupervisorClient, reason: unknown): CommandError | undefined {
    const error = carriedError(reason);
    if (!error || error.code === 'HOST_OFFLINE' || error.code === 'EFFECT_UNKNOWN') forget(local);
    return error;
  }

  function observe(status: UpdateStatus): void {
    if (leaving || status.instance.instanceId !== instance.instanceId || desktopBuild === undefined) return;
    const selection = activeSelection(status);
    if (!selection || buildName(selection.writer.build) === desktopBuild) return;
    const { rollback: _settled, ...rest } = desk;
    const carried = rollbackSettled(desk.rollback, status) ? rest : desk;
    const saved: SavedDesk = { instanceId: instance.instanceId, from: desktopBuild, selection, desk: carried };
    writeJson(resumeFile(instance), saved);
    leaving = true;
    quit();
  }

  async function view(): Promise<RuntimeView> {
    const shown = (status: Outcome<UpdateStatus>): RuntimeView =>
      desktopBuild === undefined ? { status } : { desktopBuild, status };
    const local = await client();
    if ('code' in local) return shown({ ok: false, error: local });
    const request: UpdateEnvelope<'runtime.updateStatus'> = {
      protocolMajor, commandId: randomUUID(), method: 'runtime.updateStatus', target: local.instance, params: {},
    };
    return local.query(request).then(
      status => {
        if (!sameInstance(status.instance, local.instance)) return shown({ ok: false, error: localError('INSTANCE_MISMATCH', 'none') });
        observe(status);
        return shown({ ok: true, value: status });
      },
      reason => shown({ ok: false, error: failure(local, reason) ?? localError('HOST_OFFLINE', 'sameCommand') }),
    );
  }

  // Without a definite failure the outcome is unknown. Resending the same command reads the original receipt.
  async function rollback(commandId: string, params: UpdateLookup): Promise<Receipt<UpdateStatus>> {
    const local = await client();
    if ('code' in local) return { commandId, status: 'failed', error: local };
    const request: UpdateEnvelope<'runtime.rollback'> = {
      protocolMajor, commandId, method: 'runtime.rollback', target: local.instance, params,
    };
    const receipt = await local.command(request).catch((reason): FailedReceipt => {
      const error = failure(local, reason);
      return error && error.code !== 'EFFECT_UNKNOWN'
        ? { commandId, status: 'failed', error }
        : { commandId, status: 'needsReconciliation', error: error ?? { ...localError('EFFECT_UNKNOWN', 'sameCommand'), correlationId: commandId } };
    });
    if (receipt.status === 'needsReconciliation') forget(local);
    if ('error' in receipt) return receipt;
    // This rollback is settled before the switch saves the desk.
    if (desk.rollback?.commandId === commandId) {
      const { rollback: _settled, ...rest } = desk;
      desk = rest;
    }
    observe(receipt.result);
    return receipt;
  }

  function resume(): SavedDesk | undefined {
    const file = resumeFile(instance);
    let saved: SavedDesk;
    try {
      saved = JSON.parse(readFileSync(file, 'utf8')) as SavedDesk;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    rmSync(file);
    return saved.instanceId === instance.instanceId ? saved : undefined;
  }

  return { view, rollback, remember: next => { desk = next; }, resume, observe };
}

// The route reads the supervisor through its own connection. The returned observe takes supervisor notifications.
export function mountRuntimeRoute(
  shell: Pick<Shell, 'instance' | 'handle'>, connect: ConnectSupervisor, options?: RouteOptions,
): RuntimeRoute {
  const route = createRuntimeRoute(shell.instance, connect, options);
  shell.handle(runtimeChannels.status, () => route.view());
  shell.handle(runtimeChannels.rollback, (_, commandId: string, params: UpdateLookup) => route.rollback(commandId, params));
  shell.handle(runtimeChannels.remember, (_, desk: DeskResume) => route.remember(desk));
  shell.handle(runtimeChannels.resume, () => route.resume());
  return route;
}
