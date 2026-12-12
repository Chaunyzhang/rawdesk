import { isDeepStrictEqual } from 'node:util';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { ExecutionScope, InstanceAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { RoleNotReadyReason } from '@rawdesk/contracts/work';
import { explicitProfile, type LaunchProfile } from './account-config.js';
import { placementTrustError } from './peer-placement.js';
import { roleAgent } from './role-agent.js';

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
  | { ready: true; account: ReturnType<typeof roleAgent>; profile?: LaunchProfile }
  | (RoleReadinessIssue & { ready: false; account: ReturnType<typeof roleAgent> });

function asReader(tx: Pick<TransactionReader, 'world' | 'readRow'>): TransactionReader {
  if ('commitSequence' in tx && 'findReceipt' in tx) return tx as TransactionReader;
  return { ...tx, commitSequence: 0, findReceipt: () => undefined };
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
  const reader = asReader(tx);
  const account = roleAgent(reader, role, scope, true);
  if (account.source === 'missing') {
    return { ready: false, account, reasonCode: 'notConnected', reason: '这个岗位没连 Agent，连上后自动开工。' };
  }
  if (account.source === 'explicit') {
    if (!isDeepStrictEqual(account.execution, options.instance)) {
      if (!placementTrustError(reader, account.account.registration.execution)) return { ready: true, account };
    } else {
      const profile = explicitProfile(options.instanceRoot, account.account, account.binding.selection, options.freshConfig);
      if (profile) return { ready: true, account, profile };
    }
  }
  return { ready: false, account, reasonCode: 'agentUnavailable', reason: '这个岗位选的 Agent 现在用不了，换一个或装好后自动开工。' };
}

export function toReadinessIssue(readiness: RoleReadiness): RoleReadinessIssue | undefined {
  if (readiness.ready) return undefined;
  return {
    reasonCode: readiness.reasonCode,
    reason: readiness.reason,
    ...(readiness.retryAtMs !== undefined && { retryAtMs: readiness.retryAtMs }),
  };
}
