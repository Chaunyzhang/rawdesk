import type { ErrorCode, ExecutionScope, FailedReceipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { readExecutionScope } from '@rawdesk/contracts/base';
import { getValidator as getBaseValidator } from '@rawdesk/contracts/base/validate';
import type { AccountBinding, HarnessSelection, RegisteredAccount } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import type { SessionToken } from '@rawdesk/contracts/work';
import {
  accountBindingChange, accountBindingRef, readAccountBinding, readRegisteredAccount, registerAccount, selectAccount,
  type AccountIdentityEvidence,
} from '@rawdesk/occupancy/accounts';
import { clearAgentMissing } from '@rawdesk/owner-inbox/system-messages';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { organizationObject } from '@rawdesk/organization/relations';
import { canAppointRole } from '@rawdesk/organization/workers';
import type { CommandHandler } from './execute.js';
import { checkHarnessCaller, type HarnessRequest } from './harness-ports.js';
import type { AuthenticatedCaller, DomainChanges, TransactionReader } from './ports.js';

type AccountMethod = 'occupancy.registerAccount' | 'occupancy.bindAccount';

export interface AccountCommandPorts {
  identityEvidence?(tx: TransactionReader, sourceRef: string): AccountIdentityEvidence | undefined;
  legacySelection?(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope): HarnessSelection | undefined;
  // Task-25 durably starts the handoff in the same command transaction and
  // publishes the new binding only when it publishes the new occupancy generation.
  handoff?(tx: TransactionReader, intent: {
    request: HarnessRequest<'occupancy.bindAccount'>;
    caller: AuthenticatedCaller;
    originalOccupant: Readonly<Record<string, unknown>>;
    previousSelection?: HarnessSelection;
    binding: AccountBinding;
    mode: 'carry' | 'clear';
  }): { handoffId: string; changes: DomainChanges } | FailedReceipt;
}

const validate = getValidator('#');
const validRole = getBaseValidator('#/definitions/RoleAddress');
const validScope = getBaseValidator('#/definitions/ExecutionScope');

function failure(commandId: string, code: ErrorCode, location: string): FailedReceipt {
  return { commandId, status: 'failed', error: { code, location, correlationId: commandId,
    retry: code === 'WRITE_CONFLICT' || code === 'EFFECT_UNKNOWN' ? 'reconcileFirst' :
      code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none' } };
}

function matches<Method extends AccountMethod>(request: WireCommandEnvelope, method: Method):
  request is HarnessRequest<Method> {
  return request.method === method && validate(request);
}

function checkCaller(request: HarnessRequest<AccountMethod>, caller: AuthenticatedCaller & { session?: SessionToken<'wire'> }) {
  const code = checkHarnessCaller(request, caller);
  if (code) return failure(request.commandId, code, 'target');
}

// A new appointment and an idle bind publish the same versioned binding.
// For an occupied role the handler below defers publication until the handoff.
export function bindRegisteredAccount(commandId: string, selected: ReturnType<typeof readRegisteredAccount>,
  proposed: AccountBinding, previous: () => HarnessSelection | undefined) {
  const { selection } = proposed;
  if (!selected) return failure(commandId, 'NOT_FOUND', 'params.selection.accountRef');
  if (selected.suspectedIdentitySourceRef) return failure(commandId, 'EFFECT_UNKNOWN', 'account.identity');
  const { driverId } = selected.account.registration;
  if (selection.driverId !== undefined && selection.driverId !== driverId)
    return failure(commandId, 'INVALID_ARGUMENT', 'params.selection.driverId');
  const binding = { ...proposed, selection: selectAccount({ ...selection, driverId }, previous()) };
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
  const bind: CommandHandler<AccountBinding> = {
    versionedRow(request) {
      // The executor checks versions before calling decide. Report a malformed
      // row key as a wire error before attempting to resolve it.
      const scope = request.params?.scope;
      if (request.method !== 'occupancy.bindAccount' || !validRole(request.target) || !validScope(scope)) {
        throw failure(request.commandId, 'INVALID_ARGUMENT', 'params');
      }
      const binding = request as HarnessRequest<'occupancy.bindAccount'>;
      return accountBindingRef(binding.target, binding.params.scope);
    },
    decide(tx, request, caller) {
      if (!matches(request, 'occupancy.bindAccount')) return failure(request.commandId, 'INVALID_ARGUMENT', 'params');
      const rejected = checkCaller(request, caller);
      if (rejected) return rejected;
      const { target, commandId, expectedVersion, params: { selection, occupancyGeneration, mode } } = request;
      const scope = readExecutionScope(tx.company.companyId, request.params.scope);
      if (!canAppointRole(tx, target)) return failure(commandId, 'NOT_FOUND', 'target.roleId');
      if (scope.businessId !== undefined) {
        const business = organizationObject(tx, { kind: 'node', id: scope.businessId });
        if (!business || business.archived) return failure(commandId, 'NOT_FOUND', 'params.scope.businessId');
      }
      const { current } = occupancyOf(tx, target, false);
      const occupied = typeof current?.sessionId === 'string';
      if ((occupied ? current.occupancyGeneration : 0) !== occupancyGeneration) {
        return failure(commandId, 'WRITE_CONFLICT', 'params.occupancyGeneration');
      }
      const decision = bindRegisteredAccount(commandId, readRegisteredAccount(tx, selection.accountRef),
        { role: target, scope, selection, version: expectedVersion + 1, occupancyGeneration },
        () => readAccountBinding(tx, target, scope)?.selection ?? ports.legacySelection?.(tx, target, scope));
      if ('error' in decision) return decision;
      if (!occupied) return { ...decision, changes: { rows: [...clearAgentMissing(tx, target, scope), ...decision.changes.rows] } };
      const binding = decision.result;
      if (!mode) return failure(commandId, 'INVALID_ARGUMENT', 'params.mode');
      if (!ports.handoff) return failure(commandId, 'PROTOCOL_UNSUPPORTED', 'occupancy.handoff');
      const originalScope: ExecutionScope = typeof current.businessId === 'string'
        ? { scope: 'business', companyId: target.companyId, businessId: current.businessId }
        : { scope: 'company', companyId: target.companyId };
      const previousSelection = readAccountBinding(tx, target, originalScope)?.selection ??
        ports.legacySelection?.(tx, target, originalScope);
      const handoff = ports.handoff(tx, { request, caller, binding, mode, originalOccupant: current,
        ...(previousSelection && { previousSelection }) });
      if ('error' in handoff) return handoff;
      return { changes: handoff.changes, result: { ...binding, handoffId: handoff.handoffId }, status: 'received' };
    },
  };
  return { 'occupancy.registerAccount': register, 'occupancy.bindAccount': bind };
}
