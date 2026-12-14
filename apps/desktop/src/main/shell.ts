import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, powerMonitor, type IpcMainInvokeEvent, type WebContents } from 'electron';
import {
  macOSLayout, operations as baseOperations,
  type CommandEnvelope, type CommandError, type ConversationUpdate, type CreateWorldRequest, type CreatedOrganization, type ErrorCode,
  type FailedReceipt, type InstanceAddress, type MethodOfKind, type OperationTypes, type Receipt,
  type RegisteredWorkspaceRoot, type Retry, type RoleAddress, type SentMessage,
} from '@rawdesk/contracts/base';
import { operations as organizationOperations } from '@rawdesk/contracts/organization/operations';
import { mailChannels, mailSnapshot, mailUpdate, type DeskState, type Draft, type MailSnapshot, type MailView, type Outcome, type WorldAction, type WorldOutcome } from '../preload/mail.js';
import { loadWorld } from './world-connection.js';
import type { PickedFolder } from '../preload/desk.js';
import { carriedHint } from '../shared/hint.js';
import { desktopDiagnostics, ownerAction, watchRenderer } from './diagnostics.js';

export const protocolMajor = 1;

export interface DesktopInstance {
  instanceId: string;
  instanceRoot: string;
  // Electron user data. The single-instance lock lives here, so it is per instance as well.
  userData: string;
}

// The launcher always names the instance. There is no default, so a build never attaches to prod by accident.
export function selectInstance(argv: readonly string[], home: string, accountHome = home): DesktopInstance {
  const at = argv.findIndex(arg => arg === '--instance' || arg.startsWith('--instance='));
  const instanceId = at < 0 ? undefined : argv[at]!.includes('=') ? argv[at]!.slice('--instance='.length) : argv[at + 1];
  if (!instanceId || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(instanceId)) {
    throw new Error('Start RawDesk with --instance=<instanceId>.');
  }
  if (argv.includes('--instance-root')) throw new Error('INSTANCE_MISMATCH: use --instance-root=<absolute directory>');
  const nativeDefault = macOSLayout.instanceRoot(instanceId === 'prod' ? userInfo().homedir : accountHome, instanceId);
  const registered = instanceId === 'prod' ? nativeDefault : macOSLayout.instanceRoot(home, instanceId);
  const roots = argv.filter(arg => arg.startsWith('--instance-root='));
  const explicit = roots[0]?.slice('--instance-root='.length);
  let instanceRoot = registered;
  if (explicit !== undefined) {
    if (roots.length !== 1 || !isAbsolute(explicit) || !statSync(explicit, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('INSTANCE_MISMATCH: --instance-root must name one existing absolute directory');
    }
    const actual = realpathSync.native(explicit);
    if ((instanceId === 'prod' && (!existsSync(nativeDefault) || realpathSync.native(nativeDefault) !== actual)) ||
        (existsSync(registered) && realpathSync.native(registered) !== actual)) {
      throw new Error(`INSTANCE_MISMATCH: --instance-root ${explicit} differs from the root registered for ${instanceId}`);
    }
    if (basename(actual) === instanceId) instanceRoot = actual;
    else if (!existsSync(registered)) throw new Error(`INSTANCE_MISMATCH: no registration for ${instanceId} at ${registered}`);
  } else if (instanceId !== 'prod' && home !== accountHome &&
      (!existsSync(home) || realpathSync.native(home) !== realpathSync.native(accountHome))) {
    throw new Error(`INSTANCE_MISMATCH: start the desktop with --instance-root=${registered} for this HOME`);
  }
  return { instanceId, instanceRoot, userData: join(instanceRoot, 'desktop') };
}

// Supplied by the local transport. The handshake proves `instance`. A failed request rejects with
// `{ error: CommandError }`; any other rejection means the transport lost the request.
export interface LocalClient {
  readonly instance: InstanceAddress;
  command<M extends MethodOfKind<'command'>>(request: CommandEnvelope<M>): Promise<Receipt<OperationTypes[M]['result']>>;
  query<M extends MethodOfKind<'query'>>(request: CommandEnvelope<M>, signal?: AbortSignal, onEngine?: (address: string) => void): Promise<OperationTypes[M]['result']>;
  subscribe<M extends MethodOfKind<'subscription'>>(request: CommandEnvelope<M>): AsyncIterable<OperationTypes[M]['result']>;
}

export type ConnectLocal = (endpoint: Pick<DesktopInstance, 'instanceId' | 'instanceRoot'>, commandId?: string, signal?: AbortSignal) => Promise<LocalClient>;

// The holding device's mapping from root ids to local folders. Messages and rounds carry only WorkspaceRef.
export const workspaceRootsFile = (instanceRoot: string) => join(instanceRoot, 'workspace-roots.json');

function readJson<T>(file: string, empty: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty;
    throw error;
  }
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const staged = `${file}.${process.pid}.tmp`;
  writeFileSync(staged, JSON.stringify(value, null, 2));
  renameSync(staged, file);
}

export function readWorkspaceRoots(instanceRoot: string): RegisteredWorkspaceRoot[] {
  return readJson<RegisteredWorkspaceRoot[]>(workspaceRootsFile(instanceRoot), []);
}

// The same folder on the same device keeps its root id.
export function registerWorkspaceRoot(
  instanceRoot: string, ownerDeviceId: string, chosenPath: string,
): RegisteredWorkspaceRoot {
  const localPath = realpathSync(chosenPath);
  const roots = readWorkspaceRoots(instanceRoot);
  const known = roots.find(root => root.ownerDeviceId === ownerDeviceId && root.localPath === localPath);
  if (known) return known;
  const root = { ownerDeviceId, rootId: randomUUID(), localPath };
  writeJson(workspaceRootsFile(instanceRoot), [...roots, root]);
  return root;
}

// A picked folder as a WorkspaceRef. Inside a registered root of this device it is that root plus the POSIX path
// under it, the deepest root winning; anywhere else the folder itself is registered as a new root ('.').
export function locateFolder(instanceRoot: string, ownerDeviceId: string, chosenPath: string): PickedFolder {
  const path = realpathSync(chosenPath);
  const within = (root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
  const inside = readWorkspaceRoots(instanceRoot)
    .filter(root => root.ownerDeviceId === ownerDeviceId && within(root.localPath))
    .sort((a, b) => b.localPath.length - a.localPath.length)[0];
  const root = inside ?? registerWorkspaceRoot(instanceRoot, ownerDeviceId, path);
  const relativePath = relative(root.localPath, path).split(sep).join('/') || '.';
  return { ref: { ownerDeviceId, rootId: root.rootId, relativePath }, path };
}

// The owner writes to each role in one conversation. It also holds the role's replies addressed only to the owner.
export const ownerConversationId = (role: Pick<RoleAddress, 'roleId'>) => `owner/${role.roleId}`;

export function createCompanyRequest(
  instance: InstanceAddress, root: RegisteredWorkspaceRoot,
): CreateWorldRequest {
  return {
    protocolMajor, commandId: randomUUID(), method: 'organization.create', target: instance,
    params: {
      workspace: { ownerDeviceId: root.ownerDeviceId, rootId: root.rootId, relativePath: '.' },
    },
  };
}

export function sendRequest(company: CreatedOrganization, draft: Draft): CommandEnvelope<'conversation.send'> {
  return {
    protocolMajor, commandId: draft.commandId, method: 'conversation.send', target: company.world,
    params: {
      conversationId: ownerConversationId(draft.recipient),
      messageId: draft.messageId,
      body: draft.body,
      // The role is named, so it wakes even after others joined the conversation.
      recipients: [draft.recipient],
      mentions: [draft.recipient],
      // The world may have no workspace (optional in the contract); then the message carries none.
      ...(company.workspace ? { workspace: company.workspace } : {}),
      ...(draft.correctionOf === undefined ? {} : { causeKind: 'correction', causeId: draft.correctionOf }),
      ...(draft.attachments?.length ? { attachments: draft.attachments } : {}),
    },
  };
}

export function readOrganizationRequest(instance: InstanceAddress): CommandEnvelope<'organization.read'> {
  return { protocolMajor, commandId: randomUUID(), method: 'organization.read', target: instance, params: {} };
}

// 'mailbox' reads the role's whole mailbox. 'owner' reads the owner's conversation, including the role's own replies,
// with the role's round activity so the text it is still speaking comes along.
const viewFilter = (role: RoleAddress, view: MailView) =>
  view === 'owner' ? { conversationId: ownerConversationId(role), includeRoundActivity: true } : {};

export function readRequest(role: RoleAddress, view: MailView, cursor?: string): CommandEnvelope<'conversation.read'> {
  return {
    protocolMajor, commandId: randomUUID(), method: 'conversation.read', target: role,
    params: { ...viewFilter(role, view), ...(cursor === undefined ? {} : { cursor }) },
  };
}

export function followRequest(
  role: RoleAddress, view: MailView, afterSequence: number, draftDeltas = false,
): CommandEnvelope<'conversation.subscribe'> {
  return {
    protocolMajor, commandId: randomUUID(), method: 'conversation.subscribe', target: role,
    // The desk resumes after whole commits: everything up to the end of commit afterSequence is shown.
    params: { ...viewFilter(role, view), ...(view === 'owner' && draftDeltas && { draftDeltas: true }),
      after: { commitSequence: afterSequence, atCommitEnd: true } },
  };
}

const localError = (code: ErrorCode, retry: Retry): CommandError =>
  ({ code, retry, location: 'desktop.shell', correlationId: randomUUID() });

const carriedError = (reason: unknown): CommandError | undefined =>
  (reason as { error?: CommandError } | undefined)?.error;

// Without a definite failure the outcome is unknown. Resending the same command reads the original receipt.
const failedCommand = (commandId: string, error: CommandError | undefined, hint?: string): FailedReceipt =>
  error && error.code !== 'EFFECT_UNKNOWN'
    ? { commandId, status: 'failed', error, ...(hint !== undefined ? { hint } : {}) }
    : { commandId, status: 'needsReconciliation', error: error ?? localError('EFFECT_UNKNOWN', 'sameCommand'), ...(hint !== undefined ? { hint } : {}) };

// The roster's organization form. The preload passes the renderer's request through unchanged; the envelope
// is built here. 'chooseFolder' resolves to the registered root of the folder the owner picked, or to
// undefined when the owner picked none. 'folders' lists the registered roots of this instance.
export const organizationChannels = {
  query: 'organization:query',
  command: 'organization:command',
  chooseFolder: 'organization:choose-folder',
  pickFolder: 'organization:pick-folder',
  folders: 'organization:folders',
} as const;

// Organization changes, Skill packages and revision history (H-34～36, A-16), and members created in a company.
const organizationCatalog: Readonly<Record<string, { kind: string }>> = {
  ...organizationOperations, 'organization.create': baseOperations['organization.create'],
  // The whole organization (objects, relations, settings) for the org page; mail.current only carries the roles.
  'organization.read': baseOperations['organization.read'],
};

export type OrganizationRequest = {
  method: string; target: unknown; params: unknown; expectedVersion?: number; commandId?: string;
};

const organizationKind = (method: string) =>
  Object.hasOwn(organizationCatalog, method) ? organizationCatalog[method]!.kind : undefined;

// A company is created only from the folder the owner picks (chooseWorkspace). Here organization.create
// names a company and adds a member to it.
const createsCompany = (request: OrganizationRequest) => request.method === 'organization.create' && !(
  typeof request.target === 'object' && request.target !== null
  && typeof (request.target as { worldId?: unknown }).worldId === 'string'
  && (request.target as { worldId: string }).worldId.length > 0);

const isOrganizationRequest = (request: unknown): request is OrganizationRequest =>
  typeof request === 'object' && request !== null && typeof (request as { method?: unknown }).method === 'string';

const organizationEnvelope = (request: OrganizationRequest, commandId: string) => ({
  protocolMajor, commandId, method: request.method, target: request.target, params: request.params,
  ...(request.expectedVersion === undefined ? {} : { expectedVersion: request.expectedVersion }),
}) as never;

// The local transport sends any method; its client type lists only the base group.
type AnyClient = {
  query(request: never): Promise<unknown>;
  command(request: never): Promise<Receipt<Record<string, unknown>>>;
};

const stopIterator = (updates: AsyncIterator<unknown>) => {
  void Promise.resolve(updates.return?.()).catch(() => {});
};

// Desktop modules mount further restricted channels on the same window, instance and client.
export interface Shell {
  instance: DesktopInstance;
  handle<Args extends unknown[], Result>(
    channel: string, run: (event: IpcMainInvokeEvent, ...args: Args) => Result,
  ): void;
  client(): Promise<LocalClient | CommandError>;
}

// Returns undefined when this process quits instead: no instance was named, or another process holds its lock.
// The result an IPC answer carries: an error code from an Outcome or a receipt, else ok.
function outcomeCode(value: unknown) {
  const answer = value as { ok?: boolean; error?: { code?: unknown }; status?: unknown } | null | undefined;
  if (answer && typeof answer === 'object') {
    if (typeof answer.error?.code === 'string') return answer.error.code;
    if (typeof answer.status === 'string') return answer.status;
  }
  return 'ok';
}

export function startShell(connect: ConnectLocal, argv: readonly string[] = process.argv): Shell | undefined {
  let instance: DesktopInstance;
  try {
    instance = selectInstance(argv, homedir(), userInfo().homedir);
  } catch (error) {
    dialog.showErrorBox('RawDesk', (error as Error).message);
    app.exit(1);
    return undefined;
  }
  app.setPath('userData', instance.userData);
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return undefined;
  }

  let window: BrowserWindow | undefined;
  let closing = false;
  let connecting: Promise<LocalClient> | undefined;
  let live: LocalClient | undefined;
  let unsettledCreate: CreateWorldRequest | undefined;
  // Subscriptions still waiting for a client, those stopped meanwhile, and those running.
  const pending = new Set<string>();
  const stopped = new Set<string>();
  const following = new Map<string, AsyncIterator<unknown>>();

  async function client(): Promise<LocalClient | CommandError> {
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

  // A rejection without a CommandError means the connection is gone. The next request connects again.
  function failure(local: LocalClient, reason: unknown): CommandError | undefined {
    const error = carriedError(reason);
    if (!error && live === local) {
      live = undefined;
      connecting = undefined;
    }
    return error;
  }

  // Companies the engine reported in this session. Sending takes the workspace binding from here.
  const companies = new Map<string, CreatedOrganization>();

  function deskFor(company: CreatedOrganization | undefined): DeskState {
    if (!company) return { instanceId: instance.instanceId };
    companies.set(company.world.worldId, company);
    const workspace = company.workspace;
    const root = workspace && readWorkspaceRoots(instance.instanceRoot).find(entry =>
      entry.ownerDeviceId === workspace.ownerDeviceId && entry.rootId === workspace.rootId);
    return { instanceId: instance.instanceId, company, ...(root ? { workspacePath: root.localPath } : {}) };
  }

  // The desk opens the instance's first company. Stage-1 creates one per instance.
  let opening: Promise<WorldOutcome> | undefined;
  let canStart = false;
  function desk(action?: WorldAction): Promise<WorldOutcome> {
    if (opening) return opening;
    if (action === 'start' && !canStart) action = 'retry';
    return opening = loadWorld(instance, action, async (signal, onEngine) => {
      const local = await connect(instance, undefined, signal);
      signal.throwIfAborted();
      if (local.instance.instanceId !== instance.instanceId) throw { error: localError('INSTANCE_MISMATCH', 'none') };
      const snapshot = await local.query(readOrganizationRequest(local.instance), signal, onEngine);
      signal.throwIfAborted();
      const state = deskFor(snapshot.worlds[0]);
      live = local;
      connecting = Promise.resolve(local);
      return state;
    }).then(outcome => {
      canStart = !outcome.ok && outcome.canStart === true;
      return outcome;
    }).finally(() => { opening = undefined; });
  }

  // The folder the owner actually picked. Closing the window, as quitting does, ends an open folder dialog
  // with its default folder, not a choice.
  async function pickFolder(): Promise<string | undefined> {
    const picked = await dialog.showOpenDialog(window!, { properties: ['openDirectory', 'createDirectory'] });
    const chosen = picked.filePaths[0];
    return closing || picked.canceled || !chosen ? undefined : chosen;
  }

  // Creating a world is timed in steps under the command id the engine receives: pick the folder,
  // connect to the engine, the command until its receipt, and the whole action.
  async function chooseWorkspace(): Promise<Outcome<DeskState>> {
    const action = ownerAction('createWorld');
    action.step('pickFolder');
    const chosen = await pickFolder();
    if (!chosen) { action.end(randomUUID(), 'cancelled'); return desk(); }
    action.step('connect');
    const local = await client();
    if ('code' in local) { action.end(local.correlationId, local.code); return { ok: false, error: local }; }
    const root = registerWorkspaceRoot(instance.instanceRoot, local.instance.deviceId, chosen);
    // After an unknown outcome, the same folder resends the same command and gets the original receipt.
    const request = unsettledCreate?.params.workspace.rootId === root.rootId
      ? unsettledCreate : createCompanyRequest(local.instance, root);
    action.step('command');
    const receipt = await local.command(request)
      .catch(reason => failedCommand(request.commandId, failure(local, reason), carriedHint(reason)));
    unsettledCreate = receipt.status === 'needsReconciliation' ? request : undefined;
    action.end(request.commandId, 'error' in receipt ? receipt.error.code : receipt.status);
    if ('error' in receipt) return { ok: false, error: receipt.error };
    if (!('world' in receipt.result)) return { ok: false, error: localError('PROTOCOL_UNSUPPORTED', 'none') };
    return { ok: true, value: deskFor(receipt.result) };
  }

  // The root is registered under the device id the handshake proved, before any request names it.
  async function chooseFolder(): Promise<Outcome<RegisteredWorkspaceRoot | undefined>> {
    const chosen = await pickFolder();
    if (!chosen) return { ok: true, value: undefined };
    const local = await client();
    if ('code' in local) return { ok: false, error: local };
    return { ok: true, value: registerWorkspaceRoot(instance.instanceRoot, local.instance.deviceId, chosen) };
  }

  // Only a folder the owner picked in the dialog is ever registered; the renderer never names a path.
  async function pickWorkspaceFolder(): Promise<Outcome<PickedFolder | undefined>> {
    const chosen = await pickFolder();
    if (!chosen) return { ok: true, value: undefined };
    const local = await client();
    if ('code' in local) return { ok: false, error: local };
    return { ok: true, value: locateFolder(instance.instanceRoot, local.instance.deviceId, chosen) };
  }

  async function organizationQuery(request: unknown): Promise<Outcome<unknown>> {
    if (!isOrganizationRequest(request)) return { ok: false, error: localError('INVALID_ARGUMENT', 'correctInput') };
    if (organizationKind(request.method) !== 'query') return { ok: false, error: localError('ACCESS_DENIED', 'none') };
    const local = await client();
    if ('code' in local) return { ok: false, error: local };
    return (local as unknown as AnyClient).query(organizationEnvelope(request, randomUUID())).then(
      value => ({ ok: true, value }),
      reason => ({ ok: false, error: failure(local, reason) ?? localError('HOST_OFFLINE', 'sameCommand') }),
    );
  }

  // The renderer keeps the command id until a committed receipt, so a resend repeats the same command.
  async function organizationCommand(request: unknown): Promise<Receipt<Record<string, unknown>>> {
    if (!isOrganizationRequest(request) || typeof request.commandId !== 'string' || request.commandId.length === 0) {
      return { commandId: randomUUID(), status: 'failed', error: localError('INVALID_ARGUMENT', 'correctInput') };
    }
    const { commandId } = request;
    if (organizationKind(request.method) !== 'command' || createsCompany(request)) {
      return { commandId, status: 'failed', error: localError('ACCESS_DENIED', 'none') };
    }
    const local = await client();
    if ('code' in local) return { commandId, status: 'failed', error: local };
    return (local as unknown as AnyClient).command(organizationEnvelope(request, commandId))
      .catch(reason => failedCommand(commandId, failure(local, reason), carriedHint(reason)));
  }

  async function send(draft: Draft): Promise<Receipt<SentMessage>> {
    const company = companies.get(draft.recipient.worldId);
    if (!company) {
      return { commandId: draft.commandId, status: 'failed', error: localError('INVALID_ARGUMENT', 'correctInput') };
    }
    const local = await client();
    if ('code' in local) return { commandId: draft.commandId, status: 'failed', error: local };
    const request = sendRequest(company, draft);
    return local.command(request).catch(reason => failedCommand(request.commandId, failure(local, reason), carriedHint(reason)));
  }

  async function read(role: RoleAddress, view: MailView, cursor?: string): Promise<Outcome<MailSnapshot>> {
    const local = await client();
    if ('code' in local) return { ok: false, error: local };
    return local.query(readRequest(role, view, cursor)).then(
      value => ({ ok: true, value: mailSnapshot(value) }),
      reason => ({ ok: false, error: failure(local, reason) ?? localError('HOST_OFFLINE', 'sameCommand') }),
    );
  }

  // Only expose the commit of a world this window has opened. The engine status
  // request always targets the authenticated connection, never a renderer-supplied instance.
  async function watermark(worldId: string): Promise<Outcome<{ engineLaunchId: string; commitSequence: number }>> {
    const world = companies.get(worldId)?.world;
    if (!world) return { ok: false, error: localError('INVALID_ARGUMENT', 'correctInput') };
    const local = await client();
    if ('code' in local) return { ok: false, error: local };
    const matches = (instance: InstanceAddress) =>
      instance.deviceId === world.deviceId && instance.instanceId === world.instanceId;
    if (!matches(local.instance)) return { ok: false, error: localError('INSTANCE_MISMATCH', 'none') };
    try {
      const read = (params: { worldId?: string }) => local.query({ protocolMajor, commandId: randomUUID(),
        method: 'runtime.status', target: local.instance, params });
      const status = await read({ worldId }).catch(reason => {
        const code = carriedError(reason)?.code;
        if (code === 'INVALID_ARGUMENT' || code === 'PROTOCOL_UNSUPPORTED') return read({});
        throw reason;
      });
      const latest = status.worlds.find(row => row.world.worldId === worldId && matches(row.world));
      if (!matches(status.instance) || !latest) return { ok: false, error: localError('INSTANCE_MISMATCH', 'none') };
      return { ok: true, value: { engineLaunchId: status.engineLaunchId, commitSequence: latest.commitSequence } };
    } catch (reason) {
      return { ok: false, error: failure(local, reason) ?? localError('HOST_OFFLINE', 'sameCommand') };
    }
  }

  async function follow(sender: WebContents, id: string, role: RoleAddress, view: MailView, afterSequence: number, draftDeltas?: boolean) {
    const end = (error?: CommandError) => {
      if (!sender.isDestroyed()) sender.send(mailChannels.end, id, error);
    };
    pending.add(id);
    const local = await client();
    pending.delete(id);
    if (stopped.delete(id)) return;
    if ('code' in local) {
      end(local);
      return;
    }
    let ended: CommandError | undefined;
    try {
      const updates = local.subscribe(followRequest(role, view, afterSequence, draftDeltas === true))[Symbol.asyncIterator]();
      following.set(id, updates);
      for (let next = await updates.next(); !next.done && following.has(id); next = await updates.next()) {
        if (sender.isDestroyed()) {
          stopIterator(updates);
          break;
        }
        sender.send(mailChannels.update, id, mailUpdate(next.value as ConversationUpdate));
      }
    } catch (reason) {
      ended = failure(local, reason) ?? localError('HOST_OFFLINE', 'sameCommand');
    }
    following.delete(id);
    end(ended);
  }

  // Keep one world stream per desk window. Never forward renderer-provided addresses.
  let deskStream: { token: string; iterator?: AsyncIterator<unknown> } | undefined;
  function stopWorld(token?: string) {
    if (!deskStream || (token !== undefined && deskStream.token !== token)) return;
    const ended = deskStream;
    deskStream = undefined;
    if (ended.iterator) stopIterator(ended.iterator);
  }

  async function followWorld(sender: WebContents, token: string, worldId: string) {
    const world = companies.get(worldId)?.world;
    if (!world || typeof token !== 'string' || !token.length) throw new Error('Unknown world or subscription');
    stopWorld();
    const stream = { token };
    deskStream = stream;
    const local = await client();
    if (deskStream !== stream) return;
    let ended: CommandError | undefined;
    try {
      if ('code' in local) { ended = local; return; }
      if (world.deviceId !== local.instance.deviceId || world.instanceId !== local.instance.instanceId) {
        ended = localError('INSTANCE_MISMATCH', 'none');
        return;
      }
      const iterator = local.subscribe({ protocolMajor, commandId: randomUUID(), method: 'runtime.subscribe',
        target: world, params: {} })[Symbol.asyncIterator]();
      deskStream.iterator = iterator;
      while (deskStream === stream) {
        const frame = await iterator.next();
        if (frame.done || sender.isDestroyed() || deskStream !== stream) break;
        if (frame.value.worldId !== worldId) { ended = localError('INSTANCE_MISMATCH', 'none'); break; }
        sender.send('runtime:change', token, frame.value);
      }
    } catch (reason) {
      ended = 'code' in local ? local : failure(local, reason) ?? localError('HOST_OFFLINE', 'sameCommand');
    } finally {
      if (deskStream === stream) {
        stopWorld();
        if (!sender.isDestroyed()) sender.send('runtime:closed', token, ended);
      }
    }
  }

  function unfollow(id: string) {
    const updates = following.get(id);
    if (updates) {
      following.delete(id);
      stopIterator(updates);
    } else if (pending.has(id)) {
      stopped.add(id);
    }
  }

  // The page that started these subscriptions is gone.
  function unfollowAll() {
    stopWorld();
    for (const id of [...following.keys(), ...pending]) unfollow(id);
  }

  // Only the desk window may call these channels.
  // Every call from the page is timed by its channel. Commands carry the page's own command id.
  function handle<Args extends unknown[], Result>(channel: string, run: (event: IpcMainInvokeEvent, ...args: Args) => Result) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (event.sender !== window?.webContents) throw new Error(`Rejected ${channel} from another frame.`);
      const started = performance.now();
      let result = 'ok';
      try {
        const value = await run(event, ...(args as Args));
        result = outcomeCode(value);
        return value;
      } catch (reason) {
        result = (reason as { error?: { code?: string } })?.error?.code ?? 'EFFECT_UNKNOWN';
        throw reason;
      } finally {
        const first = args[0] as { commandId?: unknown } | undefined;
        desktopDiagnostics()?.op({ method: 'ipc.' + channel, kind: channel.endsWith(':command') ? 'command' : 'query', result,
          commandId: typeof first?.commandId === 'string' ? first.commandId : undefined, durationMs: performance.now() - started });
      }
    });
  }

  handle(mailChannels.current, (_, action?: WorldAction) => desk(action === 'start' || action === 'retry' ? action : undefined));
  handle(mailChannels.chooseWorkspace, chooseWorkspace);
  handle(mailChannels.send, (_, draft: Draft) => send(draft));
  handle(mailChannels.read, (_, role: RoleAddress, view: MailView, cursor?: string) => read(role, view, cursor));
  handle(mailChannels.follow, (event, id: string, role: RoleAddress, view: MailView, afterSequence: number, draftDeltas?: boolean) => {
    void follow(event.sender, id, role, view, afterSequence, draftDeltas);
  });
  handle(mailChannels.unfollow, (_, id: string) => unfollow(id));
  handle('runtime:follow', (event, token: string, worldId: string) => {
    void followWorld(event.sender, token, worldId).catch(() => {
      if (!event.sender.isDestroyed()) event.sender.send('runtime:closed', token, localError('INVALID_ARGUMENT', 'none'));
    });
  });
  handle('runtime:unfollow', (_, token: string) => stopWorld(token));
  handle('runtime:watermark', (_, worldId: string) => watermark(worldId));
  handle(organizationChannels.query, (_, request: unknown) => organizationQuery(request));
  handle(organizationChannels.command, (_, request: unknown) => organizationCommand(request));
  handle(organizationChannels.chooseFolder, chooseFolder);
  handle(organizationChannels.pickFolder, pickWorkspaceFolder);
  handle(organizationChannels.folders, () => readWorkspaceRoots(instance.instanceRoot));

  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on('window-all-closed', () => app.quit());

  void app.whenReady().then(() => {
    window = new BrowserWindow({
      width: 1120, height: 760, title: `RawDesk · ${instance.instanceId}`,
      // macOS：不要单独一条系统标题栏，红绿灯嵌进侧栏顶上那一行（老板 2026-12-11 照 Codex）；位置对齐界面的 --layout-titlebar 44（灯的中线 22）/ --layout-lights 84；Pro 的 --p-titlebar 同
      ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 16, y: 15 } } : {}),
      webPreferences: {
        preload: join(__dirname, '../preload/preload.cjs'),
        contextIsolation: true, sandbox: true, nodeIntegration: false,
      },
    });
    window.on('close', () => { closing = true; });
    window.on('closed', unfollowAll);
    window.webContents.on('render-process-gone', unfollowAll);
    watchRenderer(window.webContents, instance.instanceRoot);
    // The desk never leaves its own page: links open in the default browser through link:open instead.
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // Reloading its own page is fine; going anywhere else is not.
    const contents = window.webContents;
    const resume = () => {
      if (!deskStream || contents.isDestroyed()) return;
      const { token } = deskStream;
      stopWorld();
      contents.send('runtime:closed', token);
    };
    powerMonitor.on('resume', resume);
    window.once('closed', () => powerMonitor.removeListener('resume', resume));
    const page = (url: string) => url.split('#')[0];
    contents.on('will-navigate', event => {
      if (page(event.url) !== page(contents.getURL())) event.preventDefault();
    });
    window.webContents.on('did-start-navigation', details => {
      if (details.isMainFrame && !details.isSameDocument) unfollowAll();
    });
    // The trusted desk only loads the renderer shipped beside it.
    void window.loadFile(join(__dirname, '../renderer/index.html'));
  });

  return { instance, handle, client };
}
