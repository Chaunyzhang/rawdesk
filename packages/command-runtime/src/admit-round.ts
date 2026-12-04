import { isDeepStrictEqual } from 'node:util';
import type { CompanyAddress, RequestEnvelope } from '@rawdesk/contracts/base';
import type { OpenRound, OpenRoundRejected, RoundTerminal } from '@rawdesk/contracts/driver';
import type { ChallengeRequest, SetLimitParams } from '@rawdesk/contracts/owner';
import type { RoundPermit, RoundRef } from '@rawdesk/contracts/round';
import { budgetConflict, limitTarget, setLimit } from '@rawdesk/budget/limits';
import { consumePermit, releaseUnsent, reservationFor, reserve, type ReservationInput } from '@rawdesk/budget/reserve';
import { correct, priceUsage, settle, type PriceLookup } from '@rawdesk/budget/settle';
import { bind, checkHolder, finishAttempt, releaseUnsentAttempt, start } from '@rawdesk/occupancy/attempt';
import { budgetAlert } from '@rawdesk/owner-inbox/budget-alert';
import { record } from '@rawdesk/owner-inbox/item';
import type { DomainChanges, TransactionReader } from './ports.js';
import type {
  AuthenticatedOwnerControl, BudgetPort, OwnerAuthorizationPort, ReservationDecision, RoundOccupancyPort,
} from './round-ports.js';

function withInbox(tx: TransactionReader, changes: DomainChanges): DomainChanges {
  const alerts = (changes.events ?? []).filter(event => event.kind === 'budget.threshold');
  if (!alerts.length) return changes;
  const items = alerts.flatMap(event => record(tx, budgetAlert(event)).rows);
  return { ...changes, rows: [...(changes.rows ?? []), ...items] };
}

export function createBudgetPort(prices: PriceLookup) {
  return {
    reserve(tx: TransactionReader, input: ReservationInput): ReservationDecision {
      if (!isDeepStrictEqual(bind(tx, input.binding.round), input.binding)) throw budgetConflict('occupancy.binding');
      let estimate = input;
      if (input.tokens) {
        const table = prices(input.binding, input.currency, input.pricingVersion, input.basis.observedAtMs);
        const quote = priceUsage(input.binding.model, input.tokens, input.currency, input.basis, input.estimatedMicros, table);
        estimate = { ...input, estimatedMicros: quote.amount, basis: quote.basis,
          ...(quote.pricingVersion && { pricingVersion: quote.pricingVersion }),
          ...(quote.pricedModel && { pricedModel: quote.pricedModel }) };
      }
      const decision = reserve(tx, estimate);
      return { ...decision, changes: withInbox(tx, decision.changes) };
    },
    consumePermit(tx: TransactionReader, permit: RoundPermit<'wire'>) {
      checkHolder(tx, permit.binding);
      return consumePermit(tx, permit);
    },
    settle(tx, consumptionId, terminal) { return withInbox(tx, settle(tx, consumptionId, terminal, prices)); },
    correct(tx, reading) { return withInbox(tx, correct(tx, reading, prices)); },
    setLimit(tx, limit, decision) { return withInbox(tx, setLimit(tx, limit, decision)); },
  } satisfies BudgetPort;
}

const occupancy: RoundOccupancyPort = { bind, start };

// Dispatch, timers and mail wakeups all call this in the company write transaction.
// The caller adds its send intent and commits the returned changes before contacting the driver.
export function admitRound(
  tx: TransactionReader, budget: BudgetPort, target: RoundRef, input: Omit<ReservationInput, 'binding'>,
): ReservationDecision {
  const binding = occupancy.bind(tx, target);
  const decision = budget.reserve(tx, { ...input, binding });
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
export function rejectRound(tx: TransactionReader, open: Pick<OpenRound<'wire'>, 'header' | 'permit'>, report: OpenRoundRejected) {
  const { header, permit } = open;
  const role = permit.binding.round.role;
  if (report.kind !== 'driver.openRejected' || report.header.requestId !== header.requestId ||
      header.sender.deviceId !== role.deviceId || header.sender.instanceId !== role.instanceId ||
      !isDeepStrictEqual(header.receiver, permit.binding.execution) ||
      !isDeepStrictEqual(report.header.sender, header.receiver) || !isDeepStrictEqual(report.header.receiver, header.sender)) {
    throw budgetConflict('budget.openRejected.request');
  }
  const changes = releaseUnsent(tx, permit, report);
  const attempt = releaseUnsentAttempt(tx, permit.binding.round);
  return withInbox(tx, { ...changes, rows: [...changes.rows, ...attempt.rows] });
}

type LimitCommand = RequestEnvelope<'budget.setLimit', CompanyAddress, SetLimitParams>;

// Task-10 supplies challengeRequest and the authorizer bound to this command, its
// authenticated caller and limitTarget(scope). Its changes contain the decision and audit.
export function authorizeBudgetLimit(
  tx: TransactionReader, command: LimitCommand, control: AuthenticatedOwnerControl, authorization: OwnerAuthorizationPort,
  challengeFor: (command: LimitCommand, targetId: string) => ChallengeRequest,
): DomainChanges {
  const { limit, proof } = command.params;
  const expected = challengeFor(command, limitTarget(limit.scope).targetId);
  const { decision, changes } = authorization.consume(tx, control, expected, proof);
  const budget = withInbox(tx, setLimit(tx, limit, decision));
  return { rows: [...(changes.rows ?? []), ...(budget.rows ?? [])], events: [...(changes.events ?? []), ...(budget.events ?? [])] };
}
