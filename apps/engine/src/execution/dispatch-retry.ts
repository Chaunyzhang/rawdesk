import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { Message, RoleAddress } from '@rawdesk/contracts/base';
import type { AccountState, RoundTerminal } from '@rawdesk/contracts/driver';
import type { Assignment, AssignmentView } from '@rawdesk/contracts/work';
import { queuedDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { isClosedWorker } from '@rawdesk/organization/workers';
import { discoveredLogin } from './account-config.js';
import { roleAgent } from './role-agent.js';
import { dispatchIssue, type RoleReadinessIssue } from './role-readiness.js';
import { attemptRef, deliveryRef, inputRef, put, wakeReturnedMail } from './wake.js';

type Retry = {
  role: RoleAddress;
  messageId: string;
  accountRef: string;
  failedAtMs: number;
  dueAtMs?: number;
  issue: RoleReadinessIssue;
};

export const retryHintRef = (attemptId: string) => ({ domain: 'execution.dispatchRetryHint', id: attemptId });

export function finishDispatches(tx: WriteTransaction, report: RoundTerminal, messageIds: Iterable<string>, failedAtMs: number) {
  const { role, attemptId } = report.target.round;
  const attempt = tx.readRow(attemptRef(attemptId))!.value;
  const { accountRef } = attempt.binding as { accountRef: string };
  const hint = tx.readRow(retryHintRef(attemptId));
  if (hint) tx.apply({ deletes: [{ ref: retryHintRef(attemptId), expectedVersion: hint.version }] });
  const sample = hint?.value as AccountState | undefined;
  const error = report.state === 'failed' && report.error?.evidenceLevel === 'direct' ? report.error : undefined;
  const reason = !error ? undefined : error.code === 'ACCOUNT_LOGIN_REQUIRED' ? 'loginRequired' :
    error.code === 'ACCOUNT_QUOTA_EXHAUSTED' ? 'quotaExhausted' :
    error.rateLimited || sample?.state === 'cooldown' || /\b429\b|too many requests|rate[ _-]limit(?:ed| exceeded)/i.test(error.vendorReason) ? 'rateLimited' : undefined;
  const reset = error?.retryAtMs ?? (reason === 'quotaExhausted' || sample?.state === 'cooldown' ? sample?.retryAtMs : undefined);
  const deadline = reset && reset > failedAtMs && reset <= 8640000000000000 ? reset : undefined;
  for (const messageId of messageIds) {
    const ref = deliveryRef(messageId, role.roleId);
    const input = tx.readRow(inputRef(ref))?.value;
    if (input?.attemptId !== attemptId) continue;
    const mail = tx.readRow({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
    if (!mail?.causeId || mail.causeKind !== 'assignment') continue;
    const assignment = tx.readRow({ domain: 'assignments.assignment', id: mail.causeId })?.value as Assignment | undefined;
    if (assignment?.origin.messageId !== messageId || !isDeepStrictEqual(assignment.offeredTo, role)) continue;
    const receipt = tx.readRow(ref)?.value;
    if (!receipt) continue;
    if (!reason || isClosedWorker(tx, role)) {
      if (receipt.status === 'consumed') put(tx, ref, receipt);
      continue;
    }
    const failures = reason === 'rateLimited' ? Number(input.rateFailures ?? 0) + 1 : 0;
    const dueAtMs = reason === 'rateLimited' ? deadline ?? failedAtMs + Math.min(15, 2 ** (failures - 1)) * 60000 :
      reason === 'quotaExhausted' ? deadline : undefined;
    const issue = dispatchIssue(reason, deadline);
    const retry: Retry = { role, messageId, accountRef, failedAtMs, issue, ...(dueAtMs && { dueAtMs }) };
    put(tx, { domain: 'execution.dispatchRetry', id: ref.id }, retry);
    put(tx, inputRef(ref), { attemptId: null, waiting: true, rateFailures: failures });
    const { readRound, readMode, ...pending } = receipt;
    put(tx, ref, { ...pending, status: 'pending', commitSequence: tx.commitSequence });
    put(tx, roundDeliveryRef(messageId, role), { ...queuedDelivery(mail, role), ...issue });
  }
}

export function releaseDispatchRetries(db: DatabaseSync, tx: WriteTransaction, nowMs: number, root?: string, switchedRole?: string) {
  for (const row of db.prepare("SELECT id FROM current_rows WHERE domain='execution.dispatchRetry'").all()) {
    const ref = { domain: 'execution.dispatchRetry', id: String(row.id) };
    const stored = tx.readRow(ref)!;
    const { role, messageId, accountRef, failedAtMs, issue, dueAtMs } = stored.value as Retry;
    const input = inputRef(deliveryRef(messageId, role.roleId));
    const pending = tx.readRow(input)?.value;
    const mail = tx.readRow({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
    const active = mail && pending?.waiting && !isClosedWorker(tx, role);
    if (active && (dueAtMs === undefined || nowMs < dueAtMs)) {
      const account = roleAgent(tx, role, undefined, true);
      const changed = account.source === 'explicit' && (account.account.accountRef !== accountRef ||
        role.roleId === switchedRole && issue.reasonCode === 'quotaExhausted' && account.agent?.driverId === 'agy');
      const status = tx.readRow({ domain: 'occupancy.accountStatus', id: accountRef })?.value;
      const recovered = Number(status?.observedAtMs) > failedAtMs && (issue.reasonCode === 'loginRequired'
        ? status?.authenticated === true || status?.state === 'available'
        : issue.reasonCode === 'quotaExhausted' && status?.state === 'available');
      const loggedIn = root && issue.reasonCode === 'loginRequired' && account.source === 'explicit' &&
        Number(discoveredLogin(root, account.account)?.loginCompletedAt) > failedAtMs;
      if (!changed && !recovered && !loggedIn) continue;
    }
    tx.apply({ deletes: [{ ref, expectedVersion: stored.version }] });
    if (!active) continue;
    put(tx, input, { attemptId: null, rateFailures: pending.rateFailures });
    put(tx, roundDeliveryRef(messageId, role), queuedDelivery(mail, role));
    wakeReturnedMail(tx, role, [messageId]);
  }
}

export function dispatchReceipt(db: DatabaseSync, result: Partial<AssignmentView> & { assignmentId?: string }) {
  const id = result.assignment?.assignmentId ?? result.assignmentId;
  if (!id) return result;
  let assignment = result.assignment;
  if (!assignment) {
    const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='assignments.assignment' AND id=?").get(id);
    if (row) assignment = JSON.parse(String(row.value_json)) as Assignment;
  }
  if (!assignment?.offeredTo) return result;
  const key = deliveryRef(assignment.origin.messageId, assignment.offeredTo.roleId).id;
  // Replays keep the original command result but report a pending launch failure
  // just like assignments.read. Never copy raw supervisor diagnostics to a role.
  const ref = roundDeliveryRef(assignment.origin.messageId, assignment.offeredTo);
  const retry = db.prepare(`SELECT json_extract(value_json,'$.issue') AS issue FROM current_rows
    WHERE domain='execution.dispatchRetry' AND id=?
    UNION ALL SELECT value_json FROM current_rows WHERE domain=? AND id=?
    AND value_json->>'state'='queued' AND value_json->>'reasonCode' IN ('workspaceUnavailable','startFailed')
    LIMIT 1`).get(key, ref.domain, ref.id);
  if (!retry) return result;
  const { reasonCode, reason, retryAtMs } = JSON.parse(String(retry.issue)) as Retry['issue'];
  const { retryAtMs: _previous, ...original } = result;
  return { ...original, reasonCode, reason, ...(retryAtMs !== undefined && { retryAtMs }) };
}
