import { randomUUID } from 'node:crypto';
import { readExecutionScope, type ErrorCode, type ExecutionScope, type FailedReceipt, type RoleAddress } from '@rawdesk/contracts/base';
import type { AccountBinding, HarnessSelection, RegisteredAccount } from '@rawdesk/contracts/harness';
import { getValidator as devicesValidator } from '@rawdesk/contracts/devices/validate';
import type { WorkspaceRef } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import type { SessionToken } from '@rawdesk/contracts/work';
import { checkSelection, readAccountBinding, readRegisteredAccount, seatExecutionScope, selectAccount } from '@rawdesk/occupancy/accounts';
import { currentRef, decideSessionLifetime, placementRef, type Occupant, type OccupantSettings } from '@rawdesk/occupancy/attempt';
import { beginHandoff, holdForSummary, placementReceipt, summaryRef, type FirstInput, type OutgoingSeat, type PlacementHandoff, type SummaryHandoff } from '@rawdesk/occupancy/handoff';
import { canAppointRole } from '@rawdesk/organization/workers';
import { accountHandlers, type AccountCommandPorts } from './account-commands.js';
import { workScope } from './assignment-commands.js';
import type { CommandHandler } from './execute.js';
import { checkHarnessCaller, type HarnessRequest } from './harness-ports.js';
import type { AuthenticatedCaller, DomainChanges, TransactionReader } from './ports.js';
import { checkSessionWrite, sameInstance } from './session-caller.js';

type Method = 'occupancy.start' | 'occupancy.replace' | 'occupancy.reset' | 'occupancy.close';
type Request = HarnessRequest<Method | 'occupancy.selectAgent'>;
const validRequest = getValidator('#');
const operations = { 'occupancy.start': 'start', 'occupancy.replace': 'replace', 'occupancy.reset': 'reset',
  'occupancy.close': 'close', 'occupancy.selectAgent': 'selectAgent' } as const;

export type PlacementTarget = {
  handoffId: string; commandId: string; role: RoleAddress; scope: ExecutionScope; mode: 'carry' | 'summary' | 'clear';
  selection: HarnessSelection; account?: RegisteredAccount; deviceId?: string; instanceId?: string; workspace?: WorkspaceRef; generation: number; sourceWatermark: number;
};

// A summary is written later by the outgoing Agent. Registration keeps what the reply is measured against.
export type SummaryRequest = Pick<SummaryHandoff, 'base' | 'capacity' | 'prompt' | 'waitUntil'>;

export interface OccupancyCommandPorts extends Omit<AccountCommandPorts, 'handoff'> {
  // The target execution combination resolves its own model/configuration and first input.
  prepare(tx: TransactionReader, target: PlacementTarget):
    { settings: Omit<OccupantSettings, 'sessionId'>; input: FirstInput | SummaryRequest; changes?: DomainChanges } | FailedReceipt;
  outgoing(tx: TransactionReader, current: Occupant, commandId: string, retiringWorker: boolean):
    { trees: OutgoingSeat['trees']; changes: DomainChanges };
  hasResumeRefusal?(tx: TransactionReader, occupied: Occupant): boolean;
  // The existing H-4 handler owns the Worker archive, worktree history and token revocation.
  closeWorker: CommandHandler;
}

export function placementFailure(commandId: string, code: ErrorCode, location: string, hint?: string): FailedReceipt {
  return { commandId, status: 'failed', ...(hint && { hint }), error: { code, location, correlationId: commandId,
    retry: code === 'WRITE_CONFLICT' || code === 'EFFECT_UNKNOWN' ? 'reconcileFirst' :
      code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none' } };
}

// Install on the world writer. A token registration from an already-issued
// callback can arrive after revocation, but it cannot make the outgoing seat writable.
export const checkPlacementWrite: typeof checkSessionWrite = (tx, command, caller) => {
  checkSessionWrite(tx, command, caller);
  if (!('session' in caller)) return;
  const session = caller.session as SessionToken;
  const placement = tx.readRow(placementRef(session.role))?.value;
  if (!placement) return;
  const seat = tx.readRow(currentRef(session.role))?.value;
  if (placement.state !== 'active' || seat?.occupancyGeneration !== session.occupancyGeneration || seat.sessionId !== session.sessionId)
    throw { error: placementFailure(command.commandId, 'ACCESS_DENIED', 'session').error };
};

function combine(...changes: DomainChanges[]): DomainChanges {
  return { rows: changes.flatMap(c => c.rows ?? []), deletes: changes.flatMap(c => c.deletes ?? []),
    events: changes.flatMap(c => c.events ?? []), outbox: changes.flatMap(c => c.outbox ?? []) };
}

function previousSelection(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope, current?: Occupant) {
  const binding = readAccountBinding(tx, role, scope);
  const selected = binding?.selection;
  if (!current) return selected;
  if (selected?.accountRef === current.accountRef) return selected;
  const driverId = readRegisteredAccount(tx, current.accountRef)?.account.registration.driverId;
  return { accountRef: current.accountRef, model: current.model, ...(current.reasoningEffort && { reasoningEffort: current.reasoningEffort }),
    ...(current.permissionMode && { permissionMode: current.permissionMode }),
    ...(driverId && { driverId }) };
}

export function occupancyHandlers(services: OccupancyCommandPorts) {
  function decide(tx: TransactionReader, request: Request, caller: AuthenticatedCaller, accountIntent?: AccountBinding) {
    const { target: role, commandId, method, params } = request;
    const fail = (code: ErrorCode, location: string, hint?: string) => placementFailure(commandId, code, location, hint);
    const denied = checkHarnessCaller(request, caller);
    if (denied) return fail(denied, 'target');
    if (caller.principal === 'role' && !accountIntent && 'selection' in params && params.selection?.permissionMode !== undefined)
      return fail('ACCESS_DENIED', 'params.selection.permissionMode');
    const legacyClose = method === 'occupancy.close' && !('kind' in request.params);
    if (!legacyClose && !canAppointRole(tx, role)) return fail('NOT_FOUND', 'target.roleId');
    const current = tx.readRow(currentRef(role))?.value;
    const occupied = typeof current?.sessionId === 'string' ? current as Occupant : undefined;
    if (tx.readRow(placementRef(role))?.value.state === 'pendingHandoff' || tx.readRow(summaryRef(role)))
      return fail('WRITE_CONFLICT', 'params.occupancyGeneration');
    if (method === 'occupancy.close' && !legacyClose && tx.readRow({ domain: 'organization.worker', id: role.roleId }))
      return fail('INVALID_ARGUMENT', 'params.kind');
    const legacy = legacyClose ? services.closeWorker.decide(tx, request, caller) : undefined;
    if (legacy && 'error' in legacy) return legacy;
    const expectedGeneration = legacyClose ? params.occupancyGeneration ?? occupied?.occupancyGeneration : params.occupancyGeneration;
    if ((occupied?.occupancyGeneration ?? 0) !== expectedGeneration || (method === 'occupancy.start' ? occupied : !occupied))
      return fail('WRITE_CONFLICT', 'params.occupancyGeneration');

    const handoffId = randomUUID();
    const sourceWatermark = tx.commitSequence - 1;
    const record: PlacementHandoff = { handoffId, commandId, role, sourceWatermark,
      generation: Number(current?.occupancyGeneration ?? 0), state: occupied ? 'pendingHandoff' : 'active',
      operation: legacyClose ? 'retireWorker' : operations[method],
      operator: { principal: caller.principal, subjectId: caller.subjectId, sourceGeneration: caller.sourceGeneration, source: caller.source } };
    let input: FirstInput | SummaryRequest | undefined;
    let settingsChanges: DomainChanges = {};
    let summaryTarget: SummaryHandoff['target'] | undefined;
    let oldScope: ExecutionScope | undefined;
    if (method !== 'occupancy.close') {
      oldScope = seatExecutionScope(role, occupied ? readExecutionScope(role.worldId, occupied) : workScope(tx, {}, role));
      const scope = seatExecutionScope(role, accountIntent ? readExecutionScope(role.worldId, accountIntent.scope) : oldScope);
      const qualifiedRemote = 'instanceId' in params && !sameInstance(params, tx.world);
      const explicit = qualifiedRemote || ('instanceId' in params && params.selection);
      const previousDriver = occupied && readRegisteredAccount(tx, occupied.accountRef)?.account.registration.driverId;
      const previous = explicit ? readAccountBinding(tx, role, oldScope)?.selection ??
        (occupied && { accountRef: occupied.accountRef, model: occupied.model,
          ...(occupied.reasoningEffort && { reasoningEffort: occupied.reasoningEffort }),
          ...(occupied.permissionMode && { permissionMode: occupied.permissionMode }), ...(previousDriver && { driverId: previousDriver }) }) :
        previousSelection(tx, role, oldScope, occupied);
      const requested = accountIntent?.selection ?? ('selection' in params ? params.selection : undefined) ?? previous;
      if (!requested) return fail('NOT_FOUND', 'params.selection.accountRef');
      const registered = readRegisteredAccount(tx, requested.accountRef);
      if (qualifiedRemote && !registered)
        return fail('NOT_FOUND', 'params.selection.accountRef');
      const existingBinding = readAccountBinding(tx, role, scope);
      if (!registered && (existingBinding || requested.accountRef !== occupied?.accountRef))
        return fail('NOT_FOUND', 'params.selection.accountRef');
      if (registered?.suspectedIdentitySourceRef) return fail('EFFECT_UNKNOWN', 'account.identity');
      const driverId = registered?.account.registration.driverId ?? previous?.driverId;
      if (requested.driverId !== undefined && driverId !== requested.driverId) return fail('INVALID_ARGUMENT', 'params.selection.driverId');
      const priorDriver = previous?.driverId ?? previousDriver ??
        (previous && readRegisteredAccount(tx, previous.accountRef)?.account.registration.driverId);
      if (caller.principal === 'role' && !accountIntent &&
          typeof previous?.permissionMode === 'string' && priorDriver && driverId && driverId !== priorDriver)
        return fail('ACCESS_DENIED', 'params.selection.accountRef');
      const inheritedDriver = previous?.driverId ??
        (previous && readRegisteredAccount(tx, previous.accountRef)?.account.registration.driverId) ?? previousDriver;
      const merged = selectAccount({ ...requested, ...(driverId && { driverId }) },
        inheritedDriver === driverId || requested.accountRef === previous?.accountRef ? previous : undefined);
      // Only a selection this command names is checked. The role's own selection was checked when it was made.
      const named = !accountIntent && 'selection' in params && params.selection !== undefined;
      const checked = accountIntent?.selection ?? (named ? checkSelection(merged, registered && services.modelFacts?.(tx, registered.account)) : merged);
      if ('invalid' in checked) return fail('INVALID_ARGUMENT', 'params.selection.' + checked.invalid, checked.hint);
      const selection = checked;
      const carryContext = 'carryContext' in params ? params.carryContext : undefined;
      if ((method === 'occupancy.replace' || method === 'occupancy.selectAgent') && typeof carryContext !== 'boolean') {
        return fail('INVALID_ARGUMENT', 'params.carryContext');
      }
      const mode: PlacementTarget['mode'] = method === 'occupancy.start' || method === 'occupancy.reset'
        ? 'clear'
        : carryContext ? 'carry' : 'summary';
      const deviceId = 'deviceId' in params ? params.deviceId : undefined;
      const placed = { ...('instanceId' in params && { instanceId: params.instanceId, workspace: params.workspace }),
        ...(deviceId && { deviceId }), ...(registered && { account: registered.account }) };
      const prepared = services.prepare(tx, { role, commandId, handoffId, scope, selection, mode,
        generation: record.generation + 1, ...placed, sourceWatermark });
      if ('error' in prepared) return prepared;
      const { settings } = prepared;
      if ('instanceId' in params && settings.execution.instanceId !== params.instanceId) return fail('PEER_IDENTITY_MISMATCH', 'params.instanceId');
      if (settings.accountRef !== selection.accountRef || (deviceId && settings.execution.deviceId !== deviceId) ||
          (registered && !sameInstance(registered.account.registration.execution, settings.execution)) ||
          (typeof selection.model === 'string' && settings.model !== selection.model) ||
          settings.reasoningEffort !== (selection.reasoningEffort ?? undefined) ||
          settings.permissionMode !== (selection.permissionMode ?? undefined))
        return fail('INVALID_ARGUMENT', 'params.selection');
      const binding = registered && (accountIntent ?? { role, scope, selection,
        version: (existingBinding?.version ?? 0) + 1, occupancyGeneration: record.generation });
      record.sessionReason = occupied
        ? (() => {
            const decision = decideSessionLifetime(occupied, settings, {
              explicitHandoff: true,
              resumeRefused: services.hasResumeRefusal?.(tx, occupied) === true,
            });
            return decision.action === 'reopen' ? decision.reason : 'handoff';
          })()
        : 'initial';
      record.successor = { settings: { ...settings, sessionId: randomUUID() }, selection, ...(binding && { binding: { ...binding, selection } }) };
      input = prepared.input;
      settingsChanges = prepared.changes ?? {};
      summaryTarget = { selection, ...placed };
    }
    if (input && 'waitUntil' in input) {
      // The outgoing Agent writes the summary in its own session. Nothing is revoked or released until it is ready.
      if (!occupied || !summaryTarget || !oldScope) return fail('INVALID_ARGUMENT', 'params.carryContext');
      const summary: SummaryHandoff = { handoffId, record, target: summaryTarget, ...input, phase: 'waiting',
        session: { sessionId: occupied.sessionId, accountRef: occupied.accountRef, execution: occupied.execution, scope: oldScope } };
      return { status: 'received' as const, result: placementReceipt(record), actionId: handoffId,
        changes: combine(settingsChanges, holdForSummary(tx, summary)) };
    }
    let retired: DomainChanges = {};
    if (occupied) {
      const { trees, changes } = services.outgoing(tx, occupied, commandId, legacyClose);
      record.outgoing = { execution: occupied.execution, sessionId: occupied.sessionId,
        ...(occupied.attemptId && { attemptId: occupied.attemptId }), trees };
      retired = changes;
    }
    const changes = combine(settingsChanges, retired, legacy?.changes ?? {}, beginHandoff(tx, record, input));
    return { status: legacy?.status ?? (occupied ? 'received' as const : 'applied' as const),
      result: legacy?.result ?? placementReceipt(record), actionId: handoffId, changes };
  }

  function handler(method: Method): CommandHandler {
    return { ...(method === 'occupancy.close' && { versionedRow(wire) {
      // The permanent role revision and its observed occupancy generation are both public.
      return { domain: wire.params?.kind === 'placement' ? 'organization.role' : 'organization.worker', id: String(wire.target.roleId) };
    } } satisfies Pick<CommandHandler, 'versionedRow'>),
    decide(tx, wire, caller) {
      if (wire.method !== method || !(method === 'occupancy.start' || method === 'occupancy.replace' ? devicesValidator('#') : validRequest)(wire)) return placementFailure(wire.commandId, 'INVALID_ARGUMENT', 'params');
      return decide(tx, wire as HarnessRequest<Method>, caller);
    } };
  }

  return { ...accountHandlers({ ...services, handoff(tx, intent) {
    const decision = decide(tx, intent.request, intent.caller, intent.binding);
    return 'error' in decision ? decision : { handoffId: decision.actionId, changes: decision.changes };
  } }), 'occupancy.start': handler('occupancy.start'), 'occupancy.replace': handler('occupancy.replace'),
  'occupancy.reset': handler('occupancy.reset'), 'occupancy.close': handler('occupancy.close') };
}
