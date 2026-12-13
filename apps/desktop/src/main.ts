import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app } from 'electron';
import { operations as approvalOperations } from '@rawdesk/contracts/approval/operations';
import { operations as collaborationOperations } from '@rawdesk/contracts/collaboration/operations';
import { operations as devicesOperations } from '@rawdesk/contracts/devices/operations';
import { operations as harnessOperations } from '@rawdesk/contracts/harness/operations';
import type { CommandError, FailedReceipt, Receipt } from '@rawdesk/contracts/base';
import { operations as interventionOperations } from '@rawdesk/contracts/intervention/operations';
import { operations as originalOperations } from '@rawdesk/contracts/original/operations';
import { operations as ownerOperations } from '@rawdesk/contracts/owner/operations';
import { operations as roundOperations } from '@rawdesk/contracts/round/operations';
import { operations as workOperations } from '@rawdesk/contracts/work/operations';
import { connectLocal, connectSupervisor } from '@rawdesk/device-transport/local';
import { fault } from '@rawdesk/diagnostics/log';
import type { OwnerControlPort } from '@rawdesk/system-integrations/darwin/owner-port';
import { loadedBuild, mountRuntimeRoute } from './main/runtime-route.js';
import { connectionTimeoutMs } from './main/world-connection.js';
import { mountAgents } from './main/agents.js';
import { forwarded, rendererReport, startDesktopDiagnostics } from './main/diagnostics.js';
import { mountFiles } from './main/files.js';
import { mountLinks } from './main/links.js';
import { mountNotify } from './main/notify.js';
import { mountOwnerControl, nativeFailure, type ConnectOwner, type DesktopSigner } from './main/owner-control.js';
import { protocolMajor, startShell, type LocalClient, type Shell } from './main/shell.js';
import type { Outcome } from './preload/mail.js';
import { decisionOperations, rulesOperations } from './renderer/approval/operations.js';
import { carriedHint } from './shared/hint.js';

// The native owner proof ships inside the signed app and loads only in this main process. It is loaded
// on first use, so a build without it still opens; confirming then fails before anything is submitted.
interface OwnerProofModule {
  // The release module takes the challenge and the displayed digest only. The development module (dev-* instances) also
  // takes the full preimage, and the approval binding when there is one, to show them in its own review; it refuses two arguments.
  confirmAndSign(challenge: Parameters<OwnerControlPort['confirmAndSign']>[0], operationDigest: string, details?: string, binding?: string):
    ReturnType<OwnerControlPort['confirmAndSign']>;
  enrollControl(): Promise<{ controlId: string; publicKey: JsonWebKey } | 'cancelled'>;
}
const ownerProofModule = () => require(join(process.resourcesPath, 'native', 'owner-proof.node')) as OwnerProofModule;

// Whichever module is installed: with the preimage first, and when the module refuses that call shape
// (INVALID_ARGUMENT, before anything is shown), with the digest only. A settings save needs the preimage.
const ownerProof: DesktopSigner = {
  async confirmAndSign(challenge, operationDigest, details, binding) {
    const module = ownerProofModule();
    if (details === undefined) return module.confirmAndSign(challenge, operationDigest);
    try {
      return await (binding === undefined ? module.confirmAndSign(challenge, operationDigest, details)
        : module.confirmAndSign(challenge, operationDigest, details, binding));
    } catch (reason) {
      if ((reason as { code?: unknown } | undefined)?.code !== 'INVALID_ARGUMENT') throw reason;
      return module.confirmAndSign(challenge, operationDigest);
    }
  },
};

// The engine loads the owner control registration from this file. Until it has one, it reads the file again
// on each request that needs the control.
const ownerControlFile = (instanceRoot: string) => join(instanceRoot, 'owner-control.json');

// Leaves either the whole new file or none; a failed write removes its staged copy.
function writeDurably(file: string, text: string) {
  const staged = `${file}.${process.pid}.tmp`;
  try {
    const fd = openSync(staged, 'w', 0o600);
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(staged, file);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
  const parent = openSync(dirname(file), 'r');
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}

// Carries a CommandError, so the owner control reports it as this failure and keeps the healthy connection.
const enrollmentFailed = (location: string): { error: CommandError } =>
  ({ error: { code: 'ACCESS_DENIED', retry: 'sameCommand', location, correlationId: randomUUID() } });

// The first request that needs the owner control registers its key, with its own system confirmation.
// Once the file exists it is never registered again.
async function enroll(instanceRoot: string) {
  const file = ownerControlFile(instanceRoot);
  if (existsSync(file)) return;
  let registration: Awaited<ReturnType<OwnerProofModule['enrollControl']>>;
  try {
    registration = await ownerProofModule().enrollControl();
  } catch (reason) {
    throw { error: nativeFailure(reason, 'desktop.owner-enroll') };
  }
  if (registration === 'cancelled') throw enrollmentFailed('desktop.owner-enroll');
  const { x, y } = registration.publicKey;
  // 65-byte X9.63 point: 0x04 || X || Y.
  const point = Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
  try {
    writeDurably(file, JSON.stringify({ controlId: registration.controlId, publicKey: point.toString('base64') }));
  } catch {
    throw enrollmentFailed('desktop.owner-enroll.write');
  }
}

let enrolling: Promise<void> | undefined;
const ensureControl = (instanceRoot: string) =>
  enrolling ??= enroll(instanceRoot).finally(() => { enrolling = undefined; });

// Operations the engine serves only to the registered owner control: owner.challenge, privacy.listGrants,
// the approval rules and decisions. Browsing (inbox, budget, occupancy) does not register.
const needsControl = new Set(Object.entries({ ...ownerOperations, ...approvalOperations })
  .filter(([, operation]) => (operation.callers as readonly string[]).includes('trustedOwner'))
  .map(([method]) => method));

// The owner control talks over the same verified local transport. The engine attaches the registered
// control to owner connections from its own instance.
const connectOwner: ConnectOwner = async endpoint => {
  const client = await (connectLocal as unknown as ConnectOwner)(endpoint);
  return {
    ...client,
    async command(request) {
      if (needsControl.has(request.method)) await ensureControl(endpoint.instanceRoot);
      return client.command(request);
    },
    async query(request) {
      if (needsControl.has(request.method)) await ensureControl(endpoint.instanceRoot);
      return client.query(request);
    },
  };
};

// Each renderer view reaches only its own operations, by kind. The channel names are '<view>:query' and
// '<view>:command', the same in preload.ts.
type Catalog = Readonly<Record<string, { kind: string }>>;
const views = {
  // Workers and assignments: the work group and the role status.
  work: { ...workOperations, 'occupancy.status': roundOperations['occupancy.status'] },
  // Interjection evidence and the targeted interrupt: the intervention group and the role status.
  intervention: { ...interventionOperations, 'occupancy.status': roundOperations['occupancy.status'] },
  // Originals: the explicit-relation read and the round activity read.
  original: originalOperations,
  // Approval cards, read by the shared item id, and the irreversible rule list. Deciding and changing the
  // list go through the owner control.
  approval: {
    'approvals.read': approvalOperations['approvals.read'], 'approvals.readRules': approvalOperations['approvals.readRules'],
  },
  // Accounts and the Agent a role runs on: register the official configuration on this device, bind it to a role,
  // start / replace / reset an occupancy, and read capabilities, capacity and recovery.
  harness: harnessOperations,
  // The owner's side of collaboration: answering an inbox item, conversations, wakeups and notifications.
  collaboration: collaborationOperations,
  // This instance's name as people see it (settings › general). Pairing stays with the owner control.
  devices: { 'devices.name': devicesOperations['devices.name'], 'devices.rename': devicesOperations['devices.rename'] },
} satisfies Record<string, Catalog>;

const kindOf = (catalog: Catalog, method: unknown) =>
  typeof method === 'string' && Object.hasOwn(catalog, method) ? catalog[method]!.kind : undefined;

const carriedError = (reason: unknown) => (reason as { error?: CommandError } | undefined)?.error;

// The renderer names the operation; the envelope is built here from its fields only.
type AnyRequest = { method: string; target: unknown; params: unknown; expectedVersion?: number; commandId?: string };
const envelope = (request: AnyRequest, commandId: string) => ({
  protocolMajor, commandId, method: request.method, target: request.target, params: request.params,
  ...(request.expectedVersion === undefined ? {} : { expectedVersion: request.expectedVersion }),
}) as never;

// The local transport sends any method; its client type lists only the base group.
type ViewClient = {
  query(request: never): Promise<unknown>;
  command(request: never): Promise<Receipt<Record<string, unknown>>>;
};
const asViewClient = (local: LocalClient) => local as unknown as ViewClient;

function mountView(shell: Pick<Shell, 'instance' | 'handle' | 'client'>, name: keyof typeof views) {
  const catalog: Catalog = views[name];
  // A failure made here carries the id of the request it answers, the same id the engine and the logs have.
  const localError = (code: CommandError['code'], retry: CommandError['retry'], correlationId: string = randomUUID()): CommandError =>
    ({ code, retry, location: `desktop.${name}`, correlationId });
  // Renderer input is checked here: a request that is not an object is refused as a wrong request.
  const isRequest = (request: unknown): request is AnyRequest => typeof request === 'object' && request !== null;
  shell.handle(`${name}:query`, async (_, request: unknown): Promise<Outcome<unknown>> => {
    const id = randomUUID();
    if (!isRequest(request)) return { ok: false, error: localError('INVALID_ARGUMENT', 'correctInput', id) };
    if (kindOf(catalog, request.method) !== 'query') return { ok: false, error: localError('ACCESS_DENIED', 'none', id) };
    const local = await shell.client();
    if ('code' in local) return { ok: false, error: { ...local, correlationId: id } };
    // A trustedOwner read, such as the rule list, makes sure the owner control is registered once the
    // instance is reached, as the owner control does.
    if (needsControl.has(request.method)) {
      const refused = await ensureControl(shell.instance.instanceRoot).then(
        () => undefined, (reason: unknown) => carriedError(reason) ?? localError('ACCESS_DENIED', 'sameCommand', id));
      if (refused) return { ok: false, error: refused };
    }
    return forwarded(request.method, id, 'query', () => asViewClient(local).query(envelope(request, id))).then(
      value => ({ ok: true, value }),
      reason => ({ ok: false, error: carriedError(reason) ?? localError('HOST_OFFLINE', 'sameCommand', id) }),
    );
  });
  if (!Object.values(catalog).some(operation => operation.kind === 'command')) return;
  // The renderer keeps the command id until a committed receipt, so a resend repeats the same command.
  shell.handle(`${name}:command`, async (_, request: unknown): Promise<Receipt<Record<string, unknown>>> => {
    // Without the renderer's own command id there is nothing to repeat, so no id is invented for the engine.
    if (!isRequest(request) || typeof request.commandId !== 'string' || request.commandId.length === 0) {
      return { commandId: randomUUID(), status: 'failed', error: localError('INVALID_ARGUMENT', 'correctInput') };
    }
    const { commandId } = request;
    if (kindOf(catalog, request.method) !== 'command') {
      return { commandId, status: 'failed', error: localError('ACCESS_DENIED', 'none', commandId) };
    }
    const local = await shell.client();
    if ('code' in local) return { commandId, status: 'failed', error: { ...local, correlationId: commandId } };
    return forwarded(request.method, commandId, 'command', () => asViewClient(local).command(envelope(request, commandId)),
      receipt => 'error' in receipt ? receipt.error.code : receipt.status).catch((reason): FailedReceipt => {
      const error = carriedError(reason);
      const hint = carriedHint(reason);
      return error && error.code !== 'EFFECT_UNKNOWN'
        ? { commandId, status: 'failed', error, ...(hint !== undefined ? { hint } : {}) }
        : { commandId, status: 'needsReconciliation', error: error ?? localError('EFFECT_UNKNOWN', 'sameCommand', commandId), ...(hint !== undefined ? { hint } : {}) };
    });
  });
}

const shell = startShell(connectLocal);
if (shell) {
  startDesktopDiagnostics(shell.instance.instanceRoot, loadedBuild(process.execPath, shell.instance.instanceRoot) ?? app.getVersion());
  // The page reports its faults and timings here; only allowlisted fields are kept.
  shell.handle('diagnostics:report', (_, report: unknown) => { rendererReport(report); });
  // Build status and rollback for the settings page, on the same route that observes supervisor notifications.
  const supervisor = () => connectSupervisor(shell.instance, AbortSignal.timeout(connectionTimeoutMs));
  const route = mountRuntimeRoute(shell, supervisor);
  const desktopBuild = loadedBuild(process.execPath, shell.instance.instanceRoot);
  const quitting = new AbortController();
  app.once('will-quit', () => quitting.abort());
  void (async () => {
    let retryMs = 250;
    while (!quitting.signal.aborted) {
      try {
        const client = await supervisor();
        for await (const status of client.subscribe({ protocolMajor, commandId: randomUUID(), method: 'runtime.watchStatus',
          target: client.instance, params: desktopBuild ? { desktopBuild } : {} })) {
          retryMs = 250;
          route.observe(status);
          if (quitting.signal.aborted) return;
        }
      } catch (reason) {
        if ((reason as { error?: CommandError })?.error?.code !== 'HOST_OFFLINE') throw reason;
      }
      await delay(retryMs, undefined, { signal: quitting.signal, ref: false }).catch(() => {});
      retryMs = Math.min(retryMs * 2, 5000);
    }
  })().catch(reason => fault(reason, { segment: 'runtime-subscription' }));
  mountOwnerControl(shell, connectOwner, ownerProof, { ...decisionOperations, ...rulesOperations });
  mountView(shell, 'work');
  mountView(shell, 'intervention');
  mountView(shell, 'original');
  mountView(shell, 'approval');
  mountView(shell, 'harness');
  mountView(shell, 'collaboration');
  mountView(shell, 'devices');
  mountLinks(shell);
  mountFiles(shell, join(shell.instance.instanceRoot, 'attachments'));
  mountNotify(shell);
  mountAgents(shell);
}
