import { isDeepStrictEqual } from 'node:util';
import type { ErrorCode, ExecutionScope, FailedReceipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { readExecutionScope } from '@rawdesk/contracts/base';
import { getValidator as getBaseValidator } from '@rawdesk/contracts/base/validate';
import type { AccountBinding, AccountRegistration, AgentRef, AgentSelectionReceipt, HarnessSelection, RegisteredAccount } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import type { SessionToken } from '@rawdesk/contracts/work';
import {
  accountBindingChange, agentBindingRef, checkSelection, readAccountBinding, readRegisteredAccount, registerAccount, sameAgent,
  seatExecutionScope, selectAccount, type AccountIdentityEvidence, type ModelFacts,
} from '@rawdesk/occupancy/accounts';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { currentRef, decideSessionLifetime, placementRef, type Occupant } from '@rawdesk/occupancy/attempt';
import { summaryRef } from '@rawdesk/occupancy/handoff';
import { organizationObject } from '@rawdesk/organization/relations';
import { canAppointRole } from '@rawdesk/organization/workers';
import { readNodeScopeCapabilities } from '@rawdesk/organization/world';
import type { CommandHandler } from './execute.js';
import { checkHarnessCaller, type HarnessRequest } from './harness-ports.js';
import type { AuthenticatedCaller, DomainChanges, TransactionReader } from './ports.js';

type AccountMethod = 'occupancy.registerAccount';

export interface AccountCommandPorts {
  agentLogin?(tx: TransactionReader, agent: AgentRef, previous?: HarnessSelection, loginRef?: string):
    { registration: AccountRegistration; accountRef?: string } | undefined;
  identityEvidence?(tx: TransactionReader, sourceRef: string): AccountIdentityEvidence | undefined;
  // The model list and launch defaults of a login. Without it only checks that need no list apply.
  modelFacts?(tx: TransactionReader, account: RegisteredAccount): ModelFacts | undefined;
  resolvedModel?(tx: TransactionReader, account: RegisteredAccount, selection: HarnessSelection): string | undefined;
  // Task-25 durably starts the handoff in the same command transaction and
  // publishes the new binding only when it publishes the new occupancy generation.
  handoff?(tx: TransactionReader, intent: {
    request: HarnessRequest<'occupancy.selectAgent'>;
    caller: AuthenticatedCaller;
    originalOccupant: Readonly<Record<string, unknown>>;
    previousSelection?: HarnessSelection;
    binding: AccountBinding;
    carryContext: boolean;
  }): { handoffId: string; changes: DomainChanges } | FailedReceipt;
}

const validate = getValidator('#');
const validRole = getBaseValidator('#/definitions/RoleAddress');
const validScope = getBaseValidator('#/definitions/ExecutionScope');

function failure(commandId: string, code: ErrorCode, location: string, hint?: string): FailedReceipt {
  return { commandId, status: 'failed', ...(hint && { hint }), error: { code, location, correlationId: commandId,
    retry: code === 'WRITE_CONFLICT' || code === 'EFFECT_UNKNOWN' ? 'reconcileFirst' :
      code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none' } };
}

function matches<Method extends AccountMethod>(request: WireCommandEnvelope, method: Method):
  request is HarnessRequest<Method> {
  return request.method === method && validate(request);
}

function checkCaller(request: HarnessRequest<AccountMethod>, caller: AuthenticatedCaller & { session?: SessionToken }) {
  const code = checkHarnessCaller(request, caller);
  if (code) return failure(request.commandId, code, 'target');
}

// A new appointment and an idle bind publish the same versioned binding.
// For an occupied role the handler below defers publication until the handoff.
export function bindRegisteredAccount(commandId: string, selected: ReturnType<typeof readRegisteredAccount>,
  proposed: AccountBinding, previous: () => HarnessSelection | undefined, facts?: (account: RegisteredAccount) => ModelFacts | undefined) {
  const { selection } = proposed;
  if (!selected) return failure(commandId, 'NOT_FOUND', 'params.selection.accountRef');
  if (selected.suspectedIdentitySourceRef) return failure(commandId, 'EFFECT_UNKNOWN', 'account.identity');
  const { driverId } = selected.account.registration;
  if (selection.driverId !== undefined && selection.driverId !== driverId)
    return failure(commandId, 'INVALID_ARGUMENT', 'params.selection.driverId');
  const checked = checkSelection(selectAccount({ ...selection, driverId }, previous()), facts?.(selected.account));
  if ('invalid' in checked) return failure(commandId, 'INVALID_ARGUMENT', 'params.selection.' + checked.invalid, checked.hint);
  const binding = { ...proposed, scope: seatExecutionScope(proposed.role, proposed.scope), selection: checked };
  return { result: binding, changes: accountBindingChange(binding), status: 'applied' as const };
}

export function accountHandlers(ports: AccountCommandPorts) {
  const register: CommandHandler<RegisteredAccount> = {
    decide(tx, request, caller) {
      if (!matches(request, 'occupancy.registerAccount')) return failure(request.commandId, 'INVALID_ARGUMENT', 'params');
      const rejected = checkCaller(request, caller);
      if (rejected) return rejected;
      const sourceRef = request.params.identityEvidenceRef;
      const evidence = sourceRef === undefined ? undefined : ports.identityEvidence?.(tx, sourceRef);
      const { pending, ...decision } = registerAccount(tx, request.params, evidence);
      return { ...decision, status: pending ? 'received' : 'applied' };
    },
  };
  function decideBinding(tx: TransactionReader, request: HarnessRequest<'occupancy.selectAgent'>, caller: AuthenticatedCaller, selection: HarnessSelection) {
    const { target, commandId, expectedVersion, params: { occupancyGeneration, carryContext } } = request;
    if (!canAppointRole(tx, target)) return failure(commandId, 'NOT_FOUND', 'target.roleId');
    const requested = readExecutionScope(tx.world.worldId, request.params.scope);
    if (target.roleId !== 'raw' && requested.scope === 'node') {
      const node = organizationObject(tx, { kind: 'node', id: requested.scopeId });
      if (!node || node.archived) return failure(commandId, 'NOT_FOUND', 'params.scope.scopeId');
      const caps = readNodeScopeCapabilities(tx, requested.scopeId);
      if (!caps || !caps.canCarryExecutionScope) {
        return failure(commandId, 'INVALID_ARGUMENT', 'params.scope.scopeId');
      }
    }
    const scope = seatExecutionScope(tx, target);
    if (target.roleId !== 'raw' && !isDeepStrictEqual(requested, scope)) {
      return failure(commandId, 'INVALID_ARGUMENT', requested.scope === 'node' ? 'params.scope.scopeId' : 'params.scope');
    }
    const { current } = occupancyOf(tx, target, false);
    const occupied = typeof current?.sessionId === 'string';
    if ((occupied ? current.occupancyGeneration : 0) !== occupancyGeneration) {
      return failure(commandId, 'WRITE_CONFLICT', 'params.occupancyGeneration');
    }
    const decision = bindRegisteredAccount(commandId, readRegisteredAccount(tx, selection.accountRef),
      { role: target, scope, selection, version: expectedVersion + 1, occupancyGeneration },
      () => readAccountBinding(tx, target, scope)?.selection, account => ports.modelFacts?.(tx, account));
    if ('error' in decision) return decision;
    // Publishing the effective binding resolves its exact missing-Agent reminder in the same SQLite transaction (015).
    if (!occupied) return decision;
    const binding = decision.result;
    const originalScope = readExecutionScope(target.worldId, current);
    const sameScope = isDeepStrictEqual(scope, originalScope);
    const previousSelection = (readAccountBinding(tx, target, scope)
      ?? (!sameScope ? readAccountBinding(tx, target, originalScope) : undefined))?.selection;
    const liveMode = previousSelection?.permissionMode ?? current.permissionMode;
    if (caller.principal === 'role' && typeof liveMode === 'string' && typeof binding.selection.permissionMode !== 'string')
      return failure(commandId, 'ACCESS_DENIED', 'params.agent');
    const registered = readRegisteredAccount(tx, binding.selection.accountRef)?.account;
    const placement = tx.readRow(placementRef(target))?.value;
    if (placement?.state === 'pendingHandoff' || tx.readRow(summaryRef(target))) {
      return failure(commandId, 'WRITE_CONFLICT', 'params.occupancyGeneration');
    }
    const lifetime = registered
      ? decideSessionLifetime(
          current as Occupant,
          { accountRef: binding.selection.accountRef, execution: registered.registration.execution },
        )
      : undefined;
    if (carryContext === undefined && lifetime?.action === 'keep' && registered) {
      const attempt = typeof current.attemptId === 'string'
        ? tx.readRow({ domain: 'occupancy.attempt', id: current.attemptId })?.value
        : undefined;
      const idle = !attempt || Boolean(attempt.terminalSourceId) || attempt.state === 'released' || attempt.state === 'terminated';
      const appliesToSeat = sameScope || isDeepStrictEqual(scope, seatExecutionScope(tx, target));
      const extraRows: NonNullable<DomainChanges['rows']>[number][] = [];
      if (idle && appliesToSeat) {
        const row = tx.readRow(currentRef(target));
        if (row) {
          const next = { ...current } as Record<string, unknown>;
          if (typeof binding.selection.model === 'string') {
            next.model = binding.selection.model;
          } else if (binding.selection.model === null) {
            next.model = ports.resolvedModel?.(tx, registered, binding.selection) ?? 'official-default';
          }
          if ('reasoningEffort' in binding.selection) {
            if (typeof binding.selection.reasoningEffort === 'string') next.reasoningEffort = binding.selection.reasoningEffort;
            else delete next.reasoningEffort;
          }
          if ('permissionMode' in binding.selection) {
            if (typeof binding.selection.permissionMode === 'string') next.permissionMode = binding.selection.permissionMode;
            else delete next.permissionMode;
          }
          if (!isDeepStrictEqual(row.value, next)) {
            extraRows.push({ ref: currentRef(target), expectedVersion: row.version, next: { version: row.version + 1, value: next } });
          }
        }
      }
      return {
        changes: { ...decision.changes, rows: [...(decision.changes.rows ?? []), ...extraRows] },
        result: { ...binding, sessionId: String(current.sessionId) },
        status: 'applied' as const,
      };
    }
    if (typeof carryContext !== 'boolean') return failure(commandId, 'INVALID_ARGUMENT', 'params.carryContext');
    if (!ports.handoff) return failure(commandId, 'PROTOCOL_UNSUPPORTED', 'occupancy.handoff');
    const handoff = ports.handoff(tx, { request, caller, binding, carryContext, originalOccupant: current,
      ...(previousSelection && { previousSelection }) });
    if ('error' in handoff) return handoff;
    return { changes: handoff.changes, result: { ...binding, handoffId: handoff.handoffId }, status: 'received' as const, actionId: handoff.handoffId };
  }
  const select: CommandHandler<AgentSelectionReceipt> = {
    versionedRow(wire) {
      if (wire.method !== 'occupancy.selectAgent' || !validRole(wire.target) || !validScope(wire.params?.scope))
        throw failure(wire.commandId, 'INVALID_ARGUMENT', 'params');
      const { target, params } = wire as HarnessRequest<'occupancy.selectAgent'>;
      const scope = params.scope.worldId === target.worldId ? seatExecutionScope(target, params.scope) : params.scope;
      return agentBindingRef(target, scope);
    },
    decide(tx, wire, caller) {
      if (wire.method !== 'occupancy.selectAgent' || !validate(wire)) return failure(wire.commandId, 'INVALID_ARGUMENT', 'params');
      const request = wire as HarnessRequest<'occupancy.selectAgent'>;
      const { commandId, target, params: { agent, loginRef, occupancyGeneration, model, reasoningEffort, permissionMode } } = request;
      const denied = checkHarnessCaller(request, caller);
      if (denied) return failure(commandId, denied, 'target');
      const scope = seatExecutionScope(target, readExecutionScope(tx.world.worldId, request.params.scope));
      if (caller.principal === 'role' && permissionMode !== undefined)
        return failure(commandId, 'ACCESS_DENIED', 'params.permissionMode');
      const prior = readAccountBinding(tx, target, scope)?.selection;
      const priorDriver = prior?.driverId ?? (prior && readRegisteredAccount(tx, prior.accountRef)?.account.registration.driverId);
      if (caller.principal === 'role' && typeof prior?.permissionMode === 'string' && priorDriver && agent.driverId !== priorDriver)
        return failure(commandId, 'ACCESS_DENIED', 'params.agent');
      const login = ports.agentLogin?.(tx, agent, prior, loginRef);
      if (!login || !sameAgent(agent, login.registration))
        return failure(commandId, 'NOT_FOUND', loginRef !== undefined ? 'params.loginRef' : 'params.agent');
      const registered = login.accountRef === undefined ? registerAccount(tx, login.registration) : undefined;
      if (registered?.pending) return failure(commandId, 'EFFECT_UNKNOWN', 'agent.login');
      const rows = registered?.changes.rows ?? [];
      const accountRef = login.accountRef ?? registered!.result.accountRef;
      // The registration and the seat change commit together. A rejected or
      // replayed selection cannot leave an orphan login or start a second handoff.
      const staged: TransactionReader = rows.length ? { ...tx, readRow(ref) {
        return rows.find(row => row.ref.domain === ref.domain && row.ref.id === ref.id)?.next ?? tx.readRow(ref);
      } } : tx;
      const selection = { accountRef, driverId: agent.driverId, ...(model !== undefined && { model }),
        ...(reasoningEffort !== undefined && { reasoningEffort }), ...(permissionMode !== undefined && { permissionMode }) };
      const decision = decideBinding(staged, request, caller, selection);
      // This command takes the model, effort and permission mode at the top of its params.
      if ('error' in decision) return decision.error.location === 'params.selection.reasoningEffort' ||
        decision.error.location === 'params.selection.permissionMode'
        ? failure(commandId, decision.error.code, decision.error.location.replace('selection.', ''), decision.hint) : decision;
      const { handoffId, sessionId } = decision.result as AccountBinding & { handoffId?: string; sessionId?: string };
      return { changes: { ...decision.changes, rows: [...rows, ...(decision.changes.rows ?? [])] },
        status: decision.status, ...(handoffId && { actionId: handoffId }), result: { role: target, occupancyGeneration,
          state: handoffId ? 'pendingHandoff' : sessionId ? 'active' : 'selected',
          ...(sessionId && { sessionId }), ...(handoffId && { handoffId }) } };
    },
  };
  return { 'occupancy.registerAccount': register, 'occupancy.selectAgent': select };
}
