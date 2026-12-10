import { isDeepStrictEqual } from 'node:util';
import type { WorldAddress, RequestEnvelope } from '@rawdesk/contracts/base';
import type { OpenRoundRejected, OpenRoundV2, RoundTerminal } from '@rawdesk/contracts/driver';
import type { ChallengeRequest, SetLimitParams } from '@rawdesk/contracts/owner';
import type { RoundPermit, RoundRef, WindowReading } from '@rawdesk/contracts/round';
import { budgetConflict, limitTarget, setLimit, type BudgetSource } from '@rawdesk/budget/limits';
import { consumePermit, observeAccountWindows, observeCreditsBalance, recordRunningConsumption, releaseUnsent, reservationFor, reserve,
  type AccountBudgetState, type CreditBalance, type ReservationInput } from '@rawdesk/budget/reserve';
import { localPrices } from '@rawdesk/budget/prices';
import { correct, correctUnsentSettlement, priceUsage, recordMeter, settle, type BudgetMeter, type PriceLookup } from '@rawdesk/budget/settle';
import { readRegisteredAccount } from '@rawdesk/occupancy/accounts';
import { bind, bindForRound, bindingMatchesSeat, checkHolder, finishAttempt, releaseUnsentAttempt, start } from '@rawdesk/occupancy/attempt';
import { readNodeScopeCapabilities } from '@rawdesk/organization/world';
import { budgetAlert } from '@rawdesk/owner-inbox/budget-alert';
import { record } from '@rawdesk/owner-inbox/item';
import type { DomainChanges, TransactionReader } from './ports.js';
import type { PricingPort } from './pricing-ports.js';
import {
  orderedUuid,
  type AuthenticatedOwnerControl, type BudgetPort, type OwnerAuthorizationPort, type ReservationDecision, type RoundOccupancyPort,
} from './round-ports.js';

export function withBudgetAlerts(tx: TransactionReader, changes: DomainChanges): DomainChanges {
  const alerts = (changes.events ?? []).filter(event => event.kind === 'budget.threshold');
  if (!alerts.length) return changes;
  const items = alerts.flatMap(event => record(tx, budgetAlert(event)).rows);
  return { ...changes, rows: [...(changes.rows ?? []), ...items] };
}

export type ReadBudgetAccountState = (tx: TransactionReader, accountRef: string) => AccountBudgetState | undefined;
const committedAccountState: ReadBudgetAccountState = (tx, id) =>
  tx.readRow({ domain: 'occupancy.accountStatus', id })?.value as AccountBudgetState | undefined;

export function transactionPrices(tx: TransactionReader): PriceLookup {
  return (binding, currency, version, atMs, model) => {
    const vendor = readRegisteredAccount(tx, binding.accountRef)?.account.registration.driverId;
    return localPrices(tx, vendor)(binding, currency, version, atMs, model);
  };
}

export function createBudgetPort(readState: ReadBudgetAccountState = committedAccountState) {
  // Both entries read the account registration, price table and node capabilities the same way.
  function estimateAndReserve(tx: TransactionReader, input: ReservationInput, mode: 'admit' | 'running'): ReservationDecision {
    if (!bindingMatchesSeat(bind(tx, input.binding.round), input.binding)) throw budgetConflict('occupancy.binding');
    const { binding, currency } = input;
    const registration = readRegisteredAccount(tx, binding.accountRef)?.account.registration;
    const status = readState(tx, binding.accountRef);
    const table = localPrices(tx, registration?.driverId)(binding, currency, input.pricingVersion, input.basis.observedAtMs);
    let estimate = input;
    if (input.tokens) {
      const quote = priceUsage(input.binding.model, input.tokens, input.currency, input.basis, input.estimatedMicros, table);
      estimate = { ...input, estimatedMicros: quote.amount, basis: quote.basis,
        ...(quote.pricingVersion && { pricingVersion: quote.pricingVersion }),
        ...(quote.pricedModel && { pricedModel: quote.pricedModel }) };
    }
    if (binding.scope === 'node') {
      const caps = typeof binding.scopeId === 'string' ? readNodeScopeCapabilities(tx, binding.scopeId) : undefined;
      if (!caps?.canCarryExecutionScope) {
        throw Object.assign(new Error('binding.scopeId'), { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'binding.scopeId' });
      }
      estimate = { ...estimate, nodeBudget: caps.carriesBudget };
    }
    const vendor = registration?.driverId ?? table?.vendor;
    const decision = (mode === 'running' ? recordRunningConsumption : reserve)(tx, estimate, { ...(vendor && { vendor }), ...(registration && { authMode: registration.authMode }),
      ...(status && { status }) });
    return { ...decision, changes: withBudgetAlerts(tx, decision.changes) };
  }
  return {
    reserve(tx: TransactionReader, input: ReservationInput): ReservationDecision {
      return estimateAndReserve(tx, input, 'admit');
    },
    recordRunning(tx: TransactionReader, input: ReservationInput): ReservationDecision {
      return estimateAndReserve(tx, input, 'running');
    },
    consumePermit(tx: TransactionReader, permit: RoundPermit) {
      checkHolder(tx, permit.binding);
      return consumePermit(tx, permit);
    },
    settle(tx, consumptionId, terminal) { return withBudgetAlerts(tx, settle(tx, consumptionId, terminal, transactionPrices(tx))); },
    correct(tx, reading) { return withBudgetAlerts(tx, correct(tx, reading, transactionPrices(tx))); },
    recordMeter(tx, meter: BudgetMeter, rawTokens) { return withBudgetAlerts(tx, recordMeter(tx, meter, transactionPrices(tx), rawTokens)); },
    observeCredits(tx, accountRef, balance) { return withBudgetAlerts(tx, observeCreditsBalance(tx, accountRef, balance)); },
    observeWindows(tx, accountRef, windows: readonly WindowReading[], source?: BudgetSource) {
      return withBudgetAlerts(tx, observeAccountWindows(tx, accountRef, windows, source));
    },
    setLimit(tx, limit, decision) { return withBudgetAlerts(tx, setLimit(tx, limit, decision)); },
  } satisfies BudgetPort & Pick<PricingPort, 'recordMeter'> & {
    observeCredits(tx: TransactionReader, accountRef: string, balance: CreditBalance): DomainChanges;
    observeWindows(tx: TransactionReader, accountRef: string, windows: readonly WindowReading[], source?: BudgetSource): DomainChanges;
  };
}

const occupancy: RoundOccupancyPort = { bind, start };

// Dispatch, timers and mail wakeups all call this in the world write transaction.
// The caller adds its send intent and commits the returned changes before contacting the driver.
export function admitRound(
  tx: TransactionReader, budget: BudgetPort, target: RoundRef, input: Omit<ReservationInput, 'binding'>,
  roundScope?: Parameters<typeof bindForRound>[2],
): ReservationDecision {
  const binding = roundScope ? bindForRound(tx, target, roundScope) : occupancy.bind(tx, target);
  const decision = budget.reserve(tx, {
    ...input,
    binding,
    permitId: input.permitId ?? orderedUuid(),
    reservationId: input.reservationId ?? orderedUuid(),
  });
  if (!decision.admitted) return decision;
  const attempt = occupancy.start(tx, decision.permit);
  return { ...decision, changes: { ...decision.changes, rows: [...(decision.changes.rows ?? []), ...(attempt.rows ?? [])] } };
}

// A turn the vendor already started, for the engine to adopt as a round. Admitted within limits as usual;
// past them, recorded with no hold, because the turn is running whatever is decided here.
export function admitStartedRound(
  tx: TransactionReader, budget: BudgetPort, target: RoundRef, input: Omit<ReservationInput, 'binding'>,
  roundScope?: Parameters<typeof bindForRound>[2],
): ReservationDecision {
  const admitted = admitRound(tx, budget, target, input, roundScope);
  if (admitted.admitted || !budget.recordRunning) return admitted;
  const binding = roundScope ? bindForRound(tx, target, roundScope) : occupancy.bind(tx, target);
  const decision = budget.recordRunning(tx, {
    ...input,
    binding,
    permitId: input.permitId ?? orderedUuid(),
    reservationId: input.reservationId ?? orderedUuid(),
  });
  if (!decision.admitted) return decision;
  const attempt = occupancy.start(tx, decision.permit);
  return { ...decision, changes: { ...decision.changes, rows: [...(decision.changes.rows ?? []), ...(attempt.rows ?? [])] } };
}

export function reattachRound(tx: TransactionReader, round: RoundRef, consumptionId: string) {
  const { value } = reservationFor(tx, consumptionId);
  checkHolder(tx, value.permit.binding);
  if (value.state !== 'reserved' || !isDeepStrictEqual(value.permit.binding.round, round) ||
      !tx.readRow({ domain: 'budget.permitUse', id: value.permit.permitId })) throw budgetConflict('budget.reattach');
  return { round, consumptionId };
}

export function settleRound(tx: TransactionReader, budget: BudgetPort, consumptionId: string, terminal: RoundTerminal) {
  const charges = budget.settle(tx, consumptionId, terminal);
  const attempt = finishAttempt(tx, terminal.target.round, terminal.sourceRef);
  return { ...charges, rows: [...(charges.rows ?? []), ...attempt.rows] };
}

// Ingest supplies the original open from the committed send intent, and a report
// from the authenticated driver. A reportAck is sent by ingest only after commit.
export function rejectRound(tx: TransactionReader, open: Pick<OpenRoundV2, 'header' | 'permit'>, report: OpenRoundRejected) {
  const { header, permit } = open;
  const role = permit.binding.round.role;
  if (report.kind !== 'driver.openRejected' || report.header.requestId !== header.requestId ||
      header.sender.deviceId !== role.deviceId || header.sender.instanceId !== role.instanceId ||
      !isDeepStrictEqual(header.receiver, permit.binding.execution) ||
      !isDeepStrictEqual(report.header.sender, header.receiver) || !isDeepStrictEqual(report.header.receiver, header.sender)) {
    throw budgetConflict('budget.openRejected.request');
  }
  if (tx.readRow({ domain: 'execution.openInput', id: permit.binding.round.attemptId })) throw budgetConflict('budget.openRejected.input');
  const reservation = tx.readRow({ domain: 'budget.reservation', id: permit.intentId });
  const changes = reservation?.value.state === 'settled' ? correctUnsentSettlement(tx, permit, report) : releaseUnsent(tx, permit, report);
  const attempt = releaseUnsentAttempt(tx, permit.binding.round, report);
  return withBudgetAlerts(tx, { ...changes, rows: [...changes.rows, ...attempt.rows] });
}

type LimitCommand = RequestEnvelope<'budget.setLimit', WorldAddress, SetLimitParams>;

// Task-10 supplies challengeRequest and the authorizer bound to this command, its
// authenticated caller and limitTarget(scope). Its changes contain the decision and audit.
export function authorizeBudgetLimit(
  tx: TransactionReader, command: LimitCommand, control: AuthenticatedOwnerControl, authorization: OwnerAuthorizationPort,
  challengeFor: (command: LimitCommand, targetId: string) => ChallengeRequest,
): DomainChanges {
  const { limit, proof } = command.params;
  const expected = challengeFor(command, limitTarget(limit.scope).targetId);
  const { decision, changes } = authorization.consume(tx, control, expected, proof);
  const budget = withBudgetAlerts(tx, setLimit(tx, limit, decision));
  return { rows: [...(changes.rows ?? []), ...(budget.rows ?? [])], events: [...(changes.events ?? []), ...(budget.events ?? [])] };
}
