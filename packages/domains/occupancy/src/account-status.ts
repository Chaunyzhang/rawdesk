import { isDeepStrictEqual as equal } from 'node:util';
import type { AccountState } from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';

type Ref = { domain: string; id: string };
type Row = { version: number; value: Record<string, unknown> };
type Reader = { readRow(ref: Ref): Row | undefined };

export const accountStatusRef = (id: string): Ref => ({ domain: 'occupancy.accountStatus', id });

export function readAccountStatus(tx: Reader, accountRef: string): AccountState {
  return publicStatus(accountRef, tx.readRow(accountStatusRef(accountRef))?.value);
}

function publicStatus(accountRef: string, value?: Row['value']): AccountState {
  if (!value) return { accountRef, state: 'unknown' };
  const { state, sourceRef, observedAtMs, retryAtMs, windows } = value as AccountState;
  return { accountRef, state, ...(sourceRef !== undefined && { sourceRef }),
    ...(observedAtMs !== undefined && { observedAtMs }), ...(retryAtMs !== undefined && { retryAtMs }),
    ...(windows !== undefined && { windows }) };
}

export function accountIsStopped(status: AccountState, nowMs: number) {
  return status.state === 'loginRequired' || status.state === 'exhausted' ||
    (status.state === 'cooldown' && (status.retryAtMs === undefined || nowMs < status.retryAtMs));
}

type StatusEvidence = Pick<AccountState, 'state' | 'sourceRef' | 'observedAtMs' | 'retryAtMs'>;
type LoginEvidence = { authenticated: boolean; sourceRef: string; observedAtMs: number };

function knownLogin(value?: Row['value']): LoginEvidence | undefined {
  const saved = value?.loginEvidence as LoginEvidence | undefined;
  if (typeof value?.observedAtMs !== 'number' || typeof value.sourceRef !== 'string') return saved;
  const { observedAtMs, sourceRef } = value;
  // Previous writers preserve private fields when publishing a fresh stop or recovery.
  if (value.state === 'loginRequired' && observedAtMs >= (saved?.observedAtMs ?? -1))
    return { authenticated: false, sourceRef, observedAtMs };
  if (observedAtMs > (saved?.observedAtMs ?? -1)) {
    if (value.loginOnlySourceRef === sourceRef) return { authenticated: true, sourceRef, observedAtMs };
    if (saved?.authenticated === false && value.state !== 'loginRequired') return;
  }
  return saved;
}

export function accountAuthenticated(tx: Reader, accountRef: string) {
  return knownLogin(tx.readRow(accountStatusRef(accountRef))?.value)?.authenticated;
}

function mergeState(before: StatusEvidence, sample: StatusEvidence, verifiedRecovery: boolean) {
  const newer = (sample.observedAtMs ?? -1) > (before.observedAtMs ?? -1);
  const activeCooldown = sample.state === 'cooldown' && before.state === 'cooldown' &&
    (sample.observedAtMs ?? -1) >= (before.observedAtMs ?? -1) &&
    (before.retryAtMs === undefined || sample.observedAtMs! < before.retryAtMs ||
      sample.observedAtMs === before.observedAtMs);
  const stricterCooldown = before.retryAtMs !== undefined &&
    (sample.retryAtMs === undefined || sample.retryAtMs > before.retryAtMs);
  const simultaneousStop = sample.observedAtMs === before.observedAtMs &&
    (sample.state === 'loginRequired' && before.state !== 'loginRequired' ||
     sample.state === 'exhausted' && (before.state === 'available' || before.state === 'cooldown' || before.state === 'unknown') ||
     sample.state === 'cooldown' && (before.state === 'available' || before.state === 'unknown'));
  const keepsStop = before.state === 'loginRequired' && sample.state !== 'loginRequired' ||
    before.state === 'exhausted' && (sample.state === 'cooldown' || sample.state === 'available') ||
    before.state === 'cooldown' && sample.state === 'available';
  const recovering = sample.state === 'available' && verifiedRecovery;
  // An official login can succeed even when the quota is unknown or exhausted.
  const signedInWithoutQuota = verifiedRecovery && before.state === 'loginRequired' &&
    (sample.state === 'exhausted' || sample.state === 'cooldown' || sample.state === 'unknown');
  const useSample = (activeCooldown ? stricterCooldown : newer || simultaneousStop || before.observedAtMs === undefined) &&
    (sample.state !== 'unknown' || before.state === 'unknown' || signedInWithoutQuota) &&
    (!keepsStop || recovering || signedInWithoutQuota);
  return useSample ? sample : before;
}

const quotaState = (state: AccountState['state']) => state === 'available' || state === 'exhausted' || state === 'cooldown';

// Login, quota, and each individual window can be reported independently.
export function observeAccountStatus(tx: Reader, observed: AccountState, verifiedRecovery = false,
  reportedState = observed.state, authenticated?: boolean, quotaRecovery: boolean | 'retry' = verifiedRecovery) {
  if (!getValidator('#/definitions/AccountState')(observed) ||
      observed.windows?.some(window => window.accountRef !== observed.accountRef) ||
      new Set(observed.windows?.map(window => window.windowId)).size !== (observed.windows?.length ?? 0))
    throw new Error('Invalid account observation');
  const { accountRef, windows: samples, ...sample } = observed;
  const ref = accountStatusRef(accountRef);
  const row = tx.readRow(ref);
  const previous = publicStatus(accountRef, row?.value);
  const { accountRef: _id, windows: history, ...before } = previous;
  const priorLogin = knownLogin(row?.value);
  const signIn = reportedState === 'loginRequired' ? false : authenticated;
  const at = sample.observedAtMs;
  const login = signIn !== undefined && sample.sourceRef && at !== undefined &&
    (at > (priorLogin?.observedAtMs ?? -1) || at === priorLogin?.observedAtMs && priorLogin.authenticated && !signIn)
    ? { authenticated: signIn, sourceRef: sample.sourceRef, observedAtMs: at } : priorLogin;
  const savedQuota = row?.value.quotaEvidence as StatusEvidence | undefined;
  const priorQuota = quotaState(before.state) && row?.value.loginOnlySourceRef !== before.sourceRef &&
    (!savedQuota || savedQuota.sourceRef !== before.sourceRef || savedQuota.observedAtMs !== before.observedAtMs) ? before : savedQuota;
  const verifiedQuota = quotaRecovery === true;
  // A fresh authorized retry retires the stop without claiming vendor quota or ordinary usage.
  const retry = quotaRecovery === 'retry' && signIn === true && login?.authenticated && at !== undefined &&
    at > Math.max(before.observedAtMs ?? -1, priorQuota?.observedAtMs ?? -1) && at >= login.observedAtMs;
  let quota = priorQuota;
  if (quotaState(reportedState))
    quota = mergeState(priorQuota ?? { state: 'unknown' }, { ...sample, state: reportedState }, verifiedQuota);
  else if (retry && priorQuota?.state !== 'available') quota = { ...sample, state: 'unknown' };
  let effective = mergeState(before, sample, verifiedRecovery);
  if (reportedState === 'loginRequired' && login?.authenticated) effective = before;
  if (quota && quota.state !== 'unknown' && effective.state !== 'loginRequired') {
    // A sign-in has no authority to retire an existing quota stop. Likewise a
    // quota-only report cannot sign a logged-out account back in.
    if (quota.state === 'exhausted' || quota.state === 'cooldown' || quotaState(reportedState) ||
        before.state === 'loginRequired' && quota.state === 'available' && (quota.observedAtMs ?? -1) > (before.observedAtMs ?? -1)) effective = quota;
  }
  const windows = new Map(history?.map(window => [window.windowId, window]));
  for (const window of samples ?? []) {
    if (window.basis.observedAtMs > (windows.get(window.windowId)?.basis.observedAtMs ?? -1))
      windows.set(window.windowId, window);
  }
  const account: AccountState = { accountRef, ...effective, ...(windows.size > 0 && { windows: [...windows.values()] }) };
  const { ordinaryUsageAllowed, loginOnlySourceRef, ...rest } = row?.value ?? {};
  const { state, sourceRef, observedAtMs, retryAtMs, windows: _windows, loginEvidence, quotaEvidence, ...extensions } = rest;
  const quotaRecovered = verifiedQuota && !!sample.sourceRef && at !== undefined && reportedState === 'available' &&
    quota?.state === 'available' && quota.sourceRef === sample.sourceRef && quota.observedAtMs === at;
  const loginOnly = retry || account.state === 'loginRequired' || quotaRecovered && account.sourceRef === sample.sourceRef ? undefined :
    verifiedRecovery && reportedState !== 'available' && login?.sourceRef === observed.sourceRef ? account.sourceRef :
    account.sourceRef === before.sourceRef ? loginOnlySourceRef : undefined;
  const value = { ...extensions, ...account, ...(quota && { quotaEvidence: quota }), ...(login && { loginEvidence: login }),
    ...(loginOnly !== undefined && { loginOnlySourceRef: loginOnly }),
    ...(ordinaryUsageAllowed !== undefined && { ordinaryUsageAllowed }) };
  if ((quotaRecovered || retry && ordinaryUsageAllowed === false) && ordinaryUsageAllowed !== undefined &&
      at !== undefined && at > Number(row?.value.ordinaryObservedAtMs ?? row?.value.balanceObservedAtMs ?? -1)) {
    // Retire the old credit-only restriction on Continue. Only reported quota proves ordinary usage.
    if (retry) delete value.ordinaryUsageAllowed;
    else value.ordinaryUsageAllowed = true;
    Object.assign(value, { ordinaryObservedAtMs: at });
  }
  const unchanged = equal(value, row?.value ?? previous);
  const version = row?.version ?? 0;
  return { account, authenticated: login?.authenticated, priorState: before.state, quota, quotaRecovered,
    changes: { rows: unchanged ? [] : [{ ref, expectedVersion: version, next: { version: version + 1, value } }] } };
}
