import { isDeepStrictEqual } from 'node:util';
import { ledgerId } from '@rawdesk/budget/limits';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { ExecutionScope, InstanceAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { AccountState } from '@rawdesk/contracts/driver';
import type { BudgetLimit, RoundAttempt } from '@rawdesk/contracts/round';
import type { RoleNotReadyReason } from '@rawdesk/contracts/work';
import { accountStatusRef, observeAccountStatus, readAccountStatus } from '@rawdesk/occupancy/account-status';
import { discoveredLogin, explicitProfile, type LaunchProfile } from './account-config.js';
import { discoveryObservation } from './account-recovery.js';
import { placementTrustError } from './peer-placement.js';
import { roleAgent } from './role-agent.js';
import { attemptRef } from './wake.js';

export type { RoleNotReadyReason };

export type RoleReadinessOptions = {
  instance: InstanceAddress;
  instanceRoot: string;
  freshConfig?: boolean;
  nowMs?: number;
};

export type RoleReadinessIssue = {
  reasonCode: RoleNotReadyReason;
  reason: string;
  retryAtMs?: number;
};

export type RoleReadiness =
  | ({
      ready: true;
      account: ReturnType<typeof roleAgent>;
      profile?: LaunchProfile;
      ordinaryUsageAllowed?: boolean | null;
      hasDiscovery: boolean;
    })
  | (RoleReadinessIssue & {
      ready: false;
      account: ReturnType<typeof roleAgent>;
      profile?: LaunchProfile;
      ordinaryUsageAllowed?: boolean | null;
      hasDiscovery: boolean;
    });

const MESSAGES = {
  notConnected: '这个岗位没连 Agent，连上后自动开工。',
  agentUnavailable: '这个岗位选的 Agent 现在用不了，换一个或装好后自动开工。',
  loginRequired: '这个岗位的 Agent 还没登录，老板登录后自动开工。',
  quotaExhaustedTimed: (clock: string) => `这个岗位的 Agent 额度用完了，预计 ${clock}恢复，恢复后自动开工。`,
  quotaExhaustedNoTime: '这个岗位的 Agent 额度用完了，恢复后自动开工。',
  rateLimited: '这个岗位的 Agent 暂时被限流，稍后自动重试。',
} as const;

function asReader(tx: Pick<TransactionReader, 'world' | 'readRow'>): TransactionReader {
  if ('commitSequence' in tx && 'findReceipt' in tx) return tx as TransactionReader;
  return { ...tx, commitSequence: 0, findReceipt: () => undefined };
}

function validFutureRetryAtMs(retryAtMs: unknown, nowMs: number): number | undefined {
  if (typeof retryAtMs !== 'number' || !Number.isSafeInteger(retryAtMs) || retryAtMs <= nowMs) return undefined;
  return retryAtMs;
}

function formatInstanceClock(retryAtMs: number): string {
  const date = new Date(retryAtMs);
  return `${date.getHours()}点${date.getMinutes()}分`;
}

function blocked(
  reasonCode: RoleNotReadyReason,
  account: ReturnType<typeof roleAgent>,
  extras?: {
    profile?: LaunchProfile;
    ordinaryUsageAllowed?: boolean | null;
    hasDiscovery?: boolean;
    retryAtMs?: number;
    nowMs?: number;
  },
): RoleReadiness {
  const nowMs = extras?.nowMs ?? Date.now();
  const futureRetryAtMs = reasonCode === 'quotaExhausted' ? validFutureRetryAtMs(extras?.retryAtMs, nowMs) : undefined;
  let reason: string;
  switch (reasonCode) {
    case 'notConnected':
      reason = MESSAGES.notConnected;
      break;
    case 'agentUnavailable':
      reason = MESSAGES.agentUnavailable;
      break;
    case 'loginRequired':
      reason = MESSAGES.loginRequired;
      break;
    case 'quotaExhausted':
      reason = futureRetryAtMs !== undefined
        ? MESSAGES.quotaExhaustedTimed(formatInstanceClock(futureRetryAtMs))
        : MESSAGES.quotaExhaustedNoTime;
      break;
    case 'rateLimited':
      reason = MESSAGES.rateLimited;
      break;
  }
  return {
    ready: false,
    reasonCode,
    reason,
    ...(futureRetryAtMs !== undefined && { retryAtMs: futureRetryAtMs }),
    account,
    ...(extras?.profile && { profile: extras.profile }),
    ...(extras?.ordinaryUsageAllowed !== undefined && { ordinaryUsageAllowed: extras.ordinaryUsageAllowed }),
    hasDiscovery: extras?.hasDiscovery ?? false,
  };
}

/**
 * Confirms via O(1) primary-key lookups whether an active cooldown window is anchored
 * to a terminal ACCOUNT_QUOTA_EXHAUSTED failure from that same round.
 */
function terminalQuotaCooldown(
  tx: Pick<TransactionReader, 'readRow'>,
  status: AccountState,
  accountRef: string,
): { quotaExhausted: true; retryAtMs?: number } | undefined {
  if (status.state !== 'cooldown' || !status.sourceRef) return undefined;
  const stop = tx.readRow({ domain: 'execution.accountStop', id: accountRef })?.value as
    { sourceRef?: string; attemptId?: string } | undefined;
  if (!stop || stop.sourceRef !== status.sourceRef || typeof stop.attemptId !== 'string') return undefined;
  const win = tx.readRow({ domain: 'execution.accountWindow', id: stop.attemptId })?.value as
    { sourceRef?: string; retryAtMs?: number } | undefined;
  if (!win || win.sourceRef !== status.sourceRef) return undefined;
  const attempt = tx.readRow(attemptRef(stop.attemptId))?.value as RoundAttempt | undefined;
  if (!attempt?.terminalSourceId) return undefined;
  const evidence = tx.readRow({
    domain: 'execution.finalEvidence',
    id: JSON.stringify([stop.attemptId, 'result', attempt.terminalSourceId, null]),
  })?.value as { body?: string } | undefined;
  if (typeof evidence?.body !== 'string') return undefined;
  try {
    const fact = JSON.parse(evidence.body) as { error?: { code?: string } };
    if (fact?.error?.code !== 'ACCOUNT_QUOTA_EXHAUSTED') return undefined;
    const retryAtMs = typeof status.retryAtMs === 'number' ? status.retryAtMs : win.retryAtMs;
    return { quotaExhausted: true, ...(typeof retryAtMs === 'number' && { retryAtMs }) };
  } catch {
    return undefined;
  }
}

function evaluateAccountState(
  reader: TransactionReader,
  account: ReturnType<typeof roleAgent> & { source: 'explicit' },
  effectiveStatus: AccountState,
  ordinaryUsageAllowed: boolean | null | undefined,
  options: { profile?: LaunchProfile; hasDiscovery: boolean; nowMs: number },
): RoleReadiness {
  const { accountRef, registration } = account.account;
  const extras = {
    ...(options.profile && { profile: options.profile }),
    ...(ordinaryUsageAllowed !== undefined && { ordinaryUsageAllowed }),
    hasDiscovery: options.hasDiscovery,
    nowMs: options.nowMs,
  };
  if (effectiveStatus.state === 'loginRequired') {
    return blocked('loginRequired', account, extras);
  }
  if (effectiveStatus.state === 'exhausted') {
    const useCredits = ordinaryUsageAllowed === false && registration.authMode !== 'apiKey';
    if (useCredits) {
      const limit = reader.readRow({
        domain: 'budget.limit',
        id: ledgerId({ kind: 'accountCredits', scopeId: accountRef }),
      })?.value as BudgetLimit | undefined;
      if (limit?.creditsEnabled === true) {
        return {
          ready: true,
          account,
          ...(options.profile && { profile: options.profile }),
          ordinaryUsageAllowed,
          hasDiscovery: options.hasDiscovery,
        };
      }
    }
    return blocked('quotaExhausted', account, {
      ...extras,
      ...(effectiveStatus.retryAtMs !== undefined && { retryAtMs: effectiveStatus.retryAtMs }),
    });
  }
  if (effectiveStatus.state === 'cooldown') {
    const quota = terminalQuotaCooldown(reader, effectiveStatus, accountRef);
    if (quota?.quotaExhausted) {
      return blocked('quotaExhausted', account, {
        ...extras,
        ...(quota.retryAtMs !== undefined && { retryAtMs: quota.retryAtMs }),
      });
    }
    return blocked('rateLimited', account, extras);
  }
  return {
    ready: true,
    account,
    ...(options.profile && { profile: options.profile }),
    ...(ordinaryUsageAllowed !== undefined && { ordinaryUsageAllowed }),
    hasDiscovery: options.hasDiscovery,
  };
}

/**
 * Pure read-only readiness judgment shared by round preparation, round admission,
 * dispatch receipt generation, and conversation delivery status projection.
 */
export function checkRoleReadiness(
  tx: Pick<TransactionReader, 'world' | 'readRow'>,
  role: RoleAddress,
  scope: ExecutionScope,
  options: RoleReadinessOptions,
): RoleReadiness {
  const nowMs = options.nowMs ?? Date.now();
  const reader = asReader(tx);
  const appointed = roleAgent(reader, role, scope, true);

  if (appointed.source === 'missing') {
    return blocked('notConnected', appointed, { nowMs });
  }
  if (appointed.source === 'unavailable' || appointed.source === 'suspectedIdentityChange') {
    return blocked('agentUnavailable', appointed, { nowMs });
  }

  const registeredAccount = appointed.account;
  const { accountRef } = registeredAccount;
  const storedRaw = reader.readRow(accountStatusRef(accountRef))?.value;
  const storedOrdinary = storedRaw?.ordinaryUsageAllowed as boolean | null | undefined;
  const storedStatus = readAccountStatus(reader, accountRef);

  const isLocal = isDeepStrictEqual(registeredAccount.registration.execution, options.instance);
  if (!isLocal) {
    if (placementTrustError(reader, registeredAccount.registration.execution)) {
      return blocked('agentUnavailable', appointed, { nowMs });
    }
    return evaluateAccountState(reader, appointed, storedStatus, storedOrdinary, {
      hasDiscovery: false,
      nowMs,
    });
  }

  const fresh = options.freshConfig ?? false;
  const profile = explicitProfile(options.instanceRoot, registeredAccount, appointed.binding.selection, fresh);
  if (!profile) {
    return blocked('agentUnavailable', appointed, { nowMs });
  }

  const found = discoveredLogin(options.instanceRoot, registeredAccount, fresh);
  const reading = found && discoveryObservation(reader, registeredAccount, found.agent, found.subject, found.capabilities);
  if (reading?.identity && reading.mismatch) {
    return blocked('agentUnavailable', appointed, { profile, hasDiscovery: true, nowMs });
  }

  if (reading && !(reading.stale && !reading.verified)) {
    const merged = observeAccountStatus(
      reader,
      reading.observed,
      reading.verified,
      reading.reportedState,
      reading.verified ? true : undefined,
    );
    let effectiveOrdinary: boolean | null | undefined = merged.changes.rows.length > 0
      ? (merged.changes.rows[0]!.next.value.ordinaryUsageAllowed as boolean | null | undefined)
      : storedOrdinary;
    if (found?.balance && typeof found.balance.ordinaryUsageAllowed === 'boolean' && reading.verified) {
      const sampleAt = reading.observed.observedAtMs ?? -1;
      const ordinaryTime = Number(storedRaw?.ordinaryObservedAtMs ??
        (typeof storedRaw?.ordinaryUsageAllowed === 'boolean' ? storedRaw?.balanceObservedAtMs : undefined) ?? -1);
      if (sampleAt > ordinaryTime || (sampleAt === ordinaryTime && !found.balance.ordinaryUsageAllowed && effectiveOrdinary === true)) {
        effectiveOrdinary = found.balance.ordinaryUsageAllowed;
      }
    }
    return evaluateAccountState(reader, appointed, merged.account, effectiveOrdinary, {
      profile,
      hasDiscovery: true,
      nowMs,
    });
  }

  return evaluateAccountState(reader, appointed, storedStatus, storedOrdinary, {
    profile,
    hasDiscovery: false,
    nowMs,
  });
}

export function toReadinessIssue(readiness: RoleReadiness): RoleReadinessIssue | undefined {
  if (readiness.ready) return undefined;
  return {
    reasonCode: readiness.reasonCode,
    reason: readiness.reason,
    ...(readiness.retryAtMs !== undefined && { retryAtMs: readiness.retryAtMs }),
  };
}
