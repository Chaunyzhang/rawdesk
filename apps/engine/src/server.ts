import type { firstCompanyThreads } from './runtime/company-threads.js';
import { deliveryTiming } from '@rawdesk/diagnostics/delivery-timing';
import { controlClockMs, markCommand } from '@rawdesk/diagnostics/control-timing';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread, workerData, type MessagePort } from 'node:worker_threads';
import {
  isCreateCompanyRequest, platformLayout, operations, type CommandEnvelope, type CommandError, type CompanyAddress, type InstanceAddress, type Message,
  type CreatedOrganization, type Receipt, type RecipientReceipt, type WireCommandEnvelope, type WorkspaceRef,
} from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import { getValidator as ownerValidator } from '@rawdesk/contracts/owner/validate';
import type { DirectMessageParams } from '@rawdesk/contracts/devices';
import { organizationHandlers, type CreatorAgent } from '@rawdesk/command-runtime/organization-commands';
import { roleAvatars } from '@rawdesk/artifact-store/role-avatars';
import type { OrganizationSubject } from '@rawdesk/contracts/organization';
import { organizationObject } from '@rawdesk/organization/relations';
import { validateGroupSelection } from '@rawdesk/organization/relations';
import { hasRole } from '@rawdesk/organization/workers';
import { workScope, workDirectory } from '@rawdesk/command-runtime/assignment-commands';
import type { SessionToken } from '@rawdesk/contracts/work';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { membershipRef, sendMessage, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { directConversation } from '@rawdesk/conversations/members';
import {
  isWorkspaceOperation, listenLocal, localFailure, readLocalIdentity, type LocalEndpoint,
} from '@rawdesk/device-transport/local';
import { localLog } from '@rawdesk/diagnostics/local-log';
import { companyAddressFor, type CompanyPreset, type PresetRole } from '@rawdesk/organization/preset';
import { mailWakeupRef, markMailPending } from '@rawdesk/wakeups/mail';
import { serveCompanyWriter, startCompanyWriter } from '@rawdesk/sqlite-store/writer';
import { incompleteCompanyInstall } from '@rawdesk/sqlite-store/company-db';
import { startCompanyReader, type CompanyRead, type CompanySnapshot } from '@rawdesk/sqlite-store/read-worker';

interface EngineStart {
  endpoint: LocalEndpoint;
  instance: InstanceAddress;
  launch: string;
  buildId: string;
  presets: string;
}

type OperationKind = 'command' | 'query' | 'subscription';
export interface EngineOperationGroup {
  operations: Readonly<Record<string, { kind: OperationKind }>>;
  validate: (request: unknown) => boolean;
}

interface ReadCompany {
  readonly changed: AbortSignal;
  read(query?: CompanyRead): Promise<CompanySnapshot>;
}
interface CompanyRuntime extends ReadCompany {
  readonly firstWrite: Promise<Receipt> | undefined;
  write(command: WireCommandEnvelope, caller: AuthenticatedCaller): Promise<Receipt>;
  close(): Promise<void>;
}
interface ReadContext {
  caller: AuthenticatedCaller;
  signal: AbortSignal;
  readonly companyIds?: readonly string[];
  company(id: string): ReadCompany;
}
export interface EngineAssembly {
  groups?: readonly EngineOperationGroup[];
  readers?: Readonly<Record<string, (request: WireCommandEnvelope, context: ReadContext) => AsyncIterable<unknown>>>;
  baseGroup?: boolean;
  companyReader?(id: string): { read: ReadCompany['read']; writerPort(): MessagePort };
  writerEntry?: URL;
  firstCompany?: ReturnType<typeof firstCompanyThreads>;
  writerData?: Record<string, unknown>;
}

function presetManifest(directory: string): CompanyPreset {
  return JSON.parse(readFileSync(join(directory, 'default', 'company.json'), 'utf8'));
}

export function mailHandlers(directory: string, company: CompanyAddress, companyDirectory?: string,
  creatorSelection?: CreatorAgent) {
  const preset = presetManifest(directory);
  const roles: PresetRole[] = preset.roles.map(key =>
    JSON.parse(readFileSync(join(directory, 'default', 'roles', key + '.json'), 'utf8')));
  const organization = organizationHandlers(preset, roles, companyDirectory === undefined ? undefined : roleAvatars(companyDirectory).prepare, creatorSelection);
  type OriginalSend = CommandEnvelope<'conversation.send', 'wire'>;
  type LocalSend = Omit<OriginalSend, 'params'> & { params: OriginalSend['params'] | (DirectMessageParams<'wire'> & { conversationId?: never }) };
  function mailConversation(wire: WireCommandEnvelope, caller: AuthenticatedCaller, tx: Parameters<CommandHandler['decide']>[0], systemNotice: boolean) {
    if (wire.params.kind !== undefined || systemNotice) return String(wire.params.conversationId);
    const { recipients, conversationId } = (wire as LocalSend).params;
    return directConversation({ ...tx.company, kind: caller.principal, subjectId: caller.subjectId }, recipients, conversationId, tx.readRow);
  }
  function invalidArgument(reason: unknown, commandId: string) {
    const domain = reason as Partial<CommandError> | null;
    if (domain?.code !== 'INVALID_ARGUMENT' || typeof domain.location !== 'string') throw reason;
    const error = { ...localFailure(domain.code, commandId).error, location: domain.location };
    return { commandId, status: 'failed' as const, error };
  }
  const send = (systemNotice: boolean): CommandHandler => ({
    versionedRow(request, caller, tx) {
      try { return membershipRef(mailConversation(request, caller, tx, systemNotice)); }
      catch (reason) { return invalidArgument(reason, request.commandId); }
    },
    decide(tx, wire, caller) {
      const request = wire as LocalSend;
      const session = (caller as AuthenticatedCaller & { session?: SessionToken<'wire'> }).session;
      const conversationId = mailConversation(request, caller, tx, systemNotice);
      const role = request.params.recipients[0];
      const explicit = request.params.scope || request.params.businessId || request.params.companyId;
      const owner = workScope(tx, explicit ? request.params : session ?? {}, role);
      const directory = workDirectory(tx, owner, role, request.params.workspace);
      const membership = tx.readRow(membershipRef(conversationId));
      const params = { ...request.params, ...(explicit || session?.scope ? owner : {}), conversationId };
      const decision = sendMessage({ ...request, params }, {
        ...directory,
        sender: { ...tx.company, kind: systemNotice ? 'system' : caller.principal, subjectId: caller.subjectId },
        hasRole: role => hasRole(tx, role),
        commitSequence: tx.commitSequence,
        ...(membership && { membership: { version: membership.version, value: membership.value as ConversationMembership } }),
      });
      validateGroupSelection(tx, owner, params, !membership?.value.kind && decision.message.recipients.length === 1
        ? decision.message.recipients : decision.message.mentions ?? []);
      const wakes = decision.wakeRecipients.flatMap(recipient =>
        markMailPending(decision.message, recipient, tx.readRow(mailWakeupRef(recipient))?.version ?? 0).rows);
      return { status: 'received', result: decision.result,
        changes: { ...decision.changes, rows: [...decision.changes.rows, ...wakes] } };
    },
  });
  return (method: string, systemNotice = false) => {
    const handler = method === 'conversation.send' ? send(systemNotice) : organization[method as keyof typeof organization];
    if (!handler) throw localFailure('INVALID_ARGUMENT');
    return { ...handler, decide(tx, request, caller) {
      if (!isDeepStrictEqual(company, tx.company)) return { commandId: request.commandId, status: 'failed',
        error: localFailure('ACCESS_DENIED', request.commandId).error };
      try { return handler.decide(tx, request, caller); } catch (reason) {
        return invalidArgument(reason, request.commandId);
      }
    } } satisfies CommandHandler;
  };
}

if (!isMainThread && workerData?.rawdeskMailWriter) serveCompanyWriter(mailHandlers(workerData.presets, workerData.company, dirname(workerData.path)));

function companyRuntime(company: CompanyAddress, path: string, presets: string, assembly: EngineAssembly, ready: boolean): CompanyRuntime {
  const db = { ...assembly.writerData, company, path, presets, rawdeskMailWriter: assembly.writerEntry === undefined };
  const shared = assembly.companyReader?.(company.companyId);
  let writer: ReturnType<typeof startCompanyWriter> | undefined;
  let reader: ReturnType<typeof startCompanyReader> | undefined;
  let firstWrite: Promise<Receipt> | undefined;
  let changed = new AbortController();
  return {
    get changed() { return changed.signal; },
    get firstWrite() { return firstWrite; },
    async write(command: WireCommandEnvelope, caller: AuthenticatedCaller) {
      writer ??= startCompanyWriter({ ...db, initializeEmpty: command.method === 'organization.create' &&
        isCreateCompanyRequest(command as CommandEnvelope<'organization.create'>), ...(shared && { readerPort: shared.writerPort() }) },
        assembly.writerEntry ?? new URL(import.meta.url), assembly.firstCompany?.take);
      markCommand(command, 'queuedMs');
      const pending = writer.request({ command, caller });
      if (!ready) firstWrite ??= pending;
      try {
        const receipt = await pending;
        ready = true;
        changed.abort();
        changed = new AbortController();
        return receipt;
      } finally { if (firstWrite === pending) firstWrite = undefined; }
    },
    async read(query: CompanyRead = {}) {
      if (!ready) await firstWrite;
      if (shared) return shared.read(query);
      reader ??= startCompanyReader(db);
      return reader.request(query);
    },
    async close() { await Promise.all([writer?.close(), reader?.close()]); },
  };
}

// Rebuild the roster from the current organization, business and role rows at one committed watermark.
function roster(company: CompanyAddress, snapshot: CompanySnapshot): CreatedOrganization | undefined {
  const organization = snapshot.rows.find(({ ref }) => ref.domain === 'organization.company' && ref.id === company.companyId);
  if (!organization) return undefined;
  const { businessId, roleIds } = organization.row.value;
  const business = snapshot.rows.find(({ ref }) => ref.domain === 'organization.business' && ref.id === businessId);
  if (!business) throw new Error('Missing organization business');
  const reader = { company, readRow: (ref: { domain: string; id: string }) =>
    snapshot.rows.find(item => item.ref.domain === ref.domain && item.ref.id === ref.id)?.row };
  const kinds: Readonly<Record<string, OrganizationSubject['kind']>> = {
    'organization.company': 'company', 'organization.business': 'node', 'organization.role': 'role',
  };
  const objects = snapshot.rows.flatMap(({ ref }) => {
    const kind = kinds[ref.domain];
    const object = kind && organizationObject(reader, { kind, id: ref.id });
    return object ? [object] : [];
  });
  const roles = (roleIds as string[]).flatMap(id => {
    const object = objects.find(item => item.subject.kind === 'role' && item.subject.id === id);
    if (!object) throw new Error('Missing organization role');
    return object.archived ? [] : [{ address: { ...company, roleId: id }, displayName: object.values.displayName! }];
  });
  const workspace = objects.find(item => item.subject.kind === 'company')?.values.office ?? business.row.value.workspace as WorkspaceRef;
  return { company, version: organization.row.version, roles, workspace, structure: { objects } };
}

export async function readRoster(company: CompanyAddress, runtime: Pick<ReadCompany, 'read'>) {
  const snapshot = await runtime.read({ domains: [
    'organization.company', 'organization.business', 'organization.role', 'organization.worker', 'organization.relation',
  ] });
  return roster(company, snapshot);
}

async function* readMailbox(wire: WireCommandEnvelope, { company, signal }: ReadContext) {
  const request = wire as CommandEnvelope<'conversation.read' | 'conversation.subscribe'>;
  const runtime = company(request.target.companyId);
  if ('cursor' in request.params) throw localFailure('INVALID_ARGUMENT', request.commandId);
  let after = request.method === 'conversation.subscribe' ? request.params.afterSequence : 0;
  while (!signal.aborted) {
    const wake = AbortSignal.any([signal, runtime.changed]);
    const { conversationId } = request.params;
    const snapshot = await runtime.read({ mailbox: { roleId: request.target.roleId, after,
      ...(conversationId !== undefined && { conversationId }) } });
    const messages: Message[] = [];
    const deliveries: RecipientReceipt[] = [];
    for (const { ref, row } of snapshot.rows) {
      if (ref.domain === 'conversations.message') messages.push(row.value as Message);
      else deliveries.push(row.value as RecipientReceipt);
    }
    const body = { messages, deliveries };
    if (request.method === 'conversation.read') {
      yield { ...body, position: { snapshotId: randomUUID(), target: request.target, filter: request.params,
        watermark: snapshot.watermark, connectionGeneration: 1, complete: true } };
      return;
    }
    after = Math.max(after, snapshot.watermark);
    if (body.messages.length || body.deliveries.length) yield { ...body, commitSequence: snapshot.watermark };
    if (!wake.aborted) await once(wake, 'abort');
  }
}

export async function startEngine(options: EngineStart, assembly: EngineAssembly = {}) {
  const { instance, endpoint, launch, buildId } = options;
  if (!isDeepStrictEqual(instance, readLocalIdentity(endpoint).instance)) throw localFailure('INSTANCE_MISMATCH');
  const directory = join(endpoint.instanceRoot, 'companies');
  const companies = new Map<string, CompanyRuntime>();
  function openCompany(id: string, create = false) {
    let runtime = companies.get(id);
    if (!runtime) {
      const path = platformLayout().companyDatabase(endpoint.instanceRoot, id);
      const installed = existsSync(path) && !incompleteCompanyInstall(path);
      if (create) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      else if (!installed) return undefined;
      runtime = companyRuntime({ ...instance, companyId: id }, path, options.presets, assembly, installed);
      companies.set(id, runtime);
    }
    return runtime;
  }
  // Rediscover databases from prior launches. Opening a runtime does not start a reader or writer thread.
  if (existsSync(directory)) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('company-')) openCompany(decodeURIComponent(entry.name.slice(8)));
    }
  }
  async function* readInstance(request: WireCommandEnvelope) {
    const status = request.method === 'runtime.status';
    const organizations: CreatedOrganization[] = [];
    const watermarks = [];
    for (const id of [...companies.keys()].sort()) {
      const company = { ...instance, companyId: id };
      const runtime = companies.get(id)!;
      if (status) {
        const snapshot = await runtime.read({ domains: ['organization.company'] });
        if (snapshot.rows.some(({ ref }) => ref.id === id)) watermarks.push({ company, commitSequence: snapshot.watermark });
      } else {
        const current = await readRoster(company, runtime);
        if (current) organizations.push(current);
      }
    }
    yield status ? { instance, engineLaunchId: launch, buildId, companies: watermarks } : { companies: organizations };
  }

  const catalog = new Map<string, { kind: OperationKind; validate: EngineOperationGroup['validate'] }>();
  for (const group of [...(assembly.baseGroup === false ? [] : [{ operations, validate: getValidator() }]), ...(assembly.groups ?? [])]) {
    for (const [method, { kind }] of Object.entries(group.operations)) {
      if (catalog.has(method)) throw new Error('Duplicate operation: ' + method);
      catalog.set(method, { kind, validate: group.validate });
    }
  }
  let coldCompanyPage = companies.size === 0;
  async function warmCompanyPage() {
    const methods = ['organization.read', 'organization.listWorkers', 'inbox.list', 'conversation.read', 'occupancy.status'];
    const validators = new Set(methods.map(method => catalog.get(method)?.validate));
    for (const validate of validators) {
      if (!validate || !('schemaEnv' in validate)) continue;
      await yieldTurn();
      try { void validate.schemaEnv; }
      catch { /* Surface a validation error through the query that uses this schema. */ }
    }
  }
  const readers = new Map(Object.entries({ 'organization.read': readInstance, 'runtime.status': readInstance,
    'conversation.read': readMailbox, 'conversation.subscribe': readMailbox, ...assembly.readers }));
  const log = localLog(endpoint.instanceRoot, buildId, 'engine', launch);
  const listener = await listenLocal(endpoint, launch, async function* ({ kind, request }, source, signal) {
    const start = performance.now();
    if (request.method === 'conversation.send' && typeof request.params?.messageId === 'string' && typeof request.target?.companyId === 'string') {
      const at = controlClockMs();
      deliveryTiming(endpoint.instanceRoot)?.(request.target.companyId, [request.params.messageId], 'received', at);
    }
    const id = typeof request.commandId === 'string' && request.commandId.length > 0 ? request.commandId : randomUUID();
    const operation = catalog.get(request.method);
    try {
      if (kind === 'command' && operation?.kind === kind && request.method === 'budget.setLimit' && request.params && !Object.hasOwn(request.params, 'proof') && !Object.hasOwn(request.params, 'desktop'))
        throw localFailure('ACCESS_DENIED', id);
      if (kind === 'command' && operation?.kind === kind && request.method === 'assignments.claim' && request.expectedVersion === undefined)
        throw { error: { code: 'WRITE_CONFLICT', location: 'expectedVersion', retry: 'reconcileFirst', correlationId: id } };
      if (!operation || operation.kind !== kind || !operation.validate(request)) {
        const failure = localFailure('INVALID_ARGUMENT', id);
        if (request.method === 'owner.applySettings' && Array.isArray(request.params?.changes)) {
          const index = request.params.changes.findIndex(item => !ownerValidator('#/definitions/SettingsChange')(item));
          if (index >= 0) failure.error.location = 'params.changes[' + index + ']';
        }
        throw failure;
      }
      if (request.params.companyId !== undefined && request.params.companyId !== request.target.companyId &&
          ['conversation.send', 'assignments.dispatch', 'budget.read', 'inbox.list'].includes(request.method)) {
        throw localFailure('INVALID_ARGUMENT', id);
      }
      markCommand(request, 'enteredMs');
      const caller: AuthenticatedCaller = { source, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
      function company(idToOpen: string) {
        const runtime = openCompany(idToOpen);
        if (!runtime) throw localFailure('INVALID_ARGUMENT', id);
        return runtime;
      }
      if (operation.kind === 'command') {
        let runtime;
        const create = request.method === 'organization.create' && request as CommandEnvelope<'organization.create'>;
        if (create && isCreateCompanyRequest(create)) {
          if (create.params.workspace.ownerDeviceId !== source.deviceId || create.params.presetId !== presetManifest(options.presets).id) {
            throw localFailure('INVALID_ARGUMENT', id);
          }
          runtime = openCompany(companyAddressFor(create, caller).companyId, true)!;
        } else {
          const companyId = request.target.companyId ??
            (isWorkspaceOperation(request.method) && companies.size === 1 ? companies.keys().next().value : undefined);
          if (!companyId) {
            const failure = localFailure('INVALID_ARGUMENT', id);
            if (isWorkspaceOperation(request.method)) failure.error.location = 'workspace.company';
            throw failure;
          }
          runtime = company(companyId);
        }
        const writing = runtime.write(request, caller);
        if (coldCompanyPage && create && isCreateCompanyRequest(create)) {
          coldCompanyPage = false;
          void warmCompanyPage();
        }
        const receipt = await writing;
        log({ commandId: id, result: 'error' in receipt ? receipt.error.code : receipt.status, durationMs: performance.now() - start });
        yield receipt;
        return;
      }
      const read = readers.get(request.method);
      if (!read) throw localFailure('PROTOCOL_UNSUPPORTED', id);
      // Company projections can open the shared reader directly, bypassing runtime.read().
      const installing = request.target.companyId && companies.get(request.target.companyId)?.firstWrite;
      if (installing) await installing;
      for await (const value of read(request, { caller, signal, company, companyIds: [...companies.keys()] })) {
        if (operation.kind === 'query') log({ commandId: id, result: 'read', durationMs: performance.now() - start });
        yield value;
      }
    } catch (reason) {
      const problem = (reason as ReturnType<typeof localFailure> | null)?.error ? reason as ReturnType<typeof localFailure> :
        localFailure(operation?.kind === 'command' ? 'EFFECT_UNKNOWN' : 'HOST_OFFLINE', id);
      log({ commandId: id, result: problem.error.code, durationMs: performance.now() - start });
      throw problem;
    }
  });
  if (coldCompanyPage) assembly.firstCompany?.prewarm();
  return { registration: { ...instance, engineLaunchId: launch }, async close() {
    await listener.close();
    await Promise.all([assembly.firstCompany?.close(), ...[...companies.values()].map(company => company.close())]);
  } };
}

// Called by bin/engine.js. Writer workers load this same module and install only their synchronous handlers.
export async function runEngine(argv = process.argv.slice(2), assembly: EngineAssembly = {}) {
  if (!isMainThread) return;
  if (!process.send) throw new Error('Engine requires supervisor registration');
  const [options] = await once(process, 'message') as [EngineStart];
  if (!argv.includes('--instance=' + options.endpoint.instanceId)) throw localFailure('INSTANCE_MISMATCH');
  const engine = await startEngine(options, assembly);
  const stop = () => { void engine.close().finally(() => process.exit()); };
  process.once('disconnect', stop);
  process.once('SIGTERM', stop);
  process.send(engine.registration);
}
