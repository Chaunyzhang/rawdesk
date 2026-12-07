import { isDeepStrictEqual as equal } from 'node:util';
import type { AccountState } from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';

type Ref = { domain: string; id: string };
type Row = { version: number; value: Record<string, unknown> };
type Reader = { readRow(ref: Ref): Row | undefined };

export const accountStatusRef = (id: string): Ref => ({ domain: 'occupancy.accountStatus', id });

export function readAccountStatus(tx: Reader, accountRef: string): AccountState {
  const value = tx.readRow(accountStatusRef(accountRef))?.value;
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

// A status sample can omit its windows, or report an unknown account state.
// Either way the last evidence retains its own timestamp.
export function observeAccountStatus(tx: Reader, observed: AccountState, verifiedRecovery = false,
  reportedState = observed.state) {
  if (!getValidator('#/definitions/AccountState')(observed) ||
      observed.windows?.some(window => window.accountRef !== observed.accountRef) ||
      new Set(observed.windows?.map(window => window.windowId)).size !== (observed.windows?.length ?? 0))
    throw new Error('Invalid account observation');
  const { accountRef, windows: samples, ...sample } = observed;
  const ref = accountStatusRef(accountRef);
  const row = tx.readRow(ref);
  const previous = readAccountStatus(tx, accountRef);
  const { windows: history, ...before } = previous;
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
    (sample.state === 'exhausted' || sample.state === 'unknown');
  const useSample = (activeCooldown ? stricterCooldown : !row || newer || simultaneousStop) &&
    (sample.state !== 'unknown' || before.state === 'unknown' || signedInWithoutQuota) &&
    (!keepsStop || recovering || signedInWithoutQuota);
  const windows = new Map(history?.map(window => [window.windowId, window]));
  for (const window of samples ?? []) {
    if (window.basis.observedAtMs > (windows.get(window.windowId)?.basis.observedAtMs ?? -1))
      windows.set(window.windowId, window);
  }
  const account: AccountState = { ...(useSample ? { accountRef, ...sample } : before),
    ...(windows.size > 0 && { windows: [...windows.values()] }) };
  if (equal(account, previous)) return { account, changes: { rows: [] } };
  // Credits belong to budget. Remove the former ordinary-window denial only
  // when fresh official evidence says that ordinary dispatch is available.
  const { state, sourceRef, observedAtMs, retryAtMs, windows: _windows, ordinaryUsageAllowed, loginOnlySourceRef, ...extensions } = row?.value ?? {};
  // A verified login permits an original-session retry. Only a quota observation
  // can clear a quota reminder. Bind this distinction to the evidence so an
  // older writer that preserves extensions can still publish fresh recovery.
  const loginConfirmed = verifiedRecovery && reportedState !== 'available' && account.state !== 'loginRequired';
  const loginOnly = useSample ? (loginConfirmed ? account.sourceRef : undefined) : loginOnlySourceRef;
  const value = { ...extensions, ...account, ...(loginOnly !== undefined && { loginOnlySourceRef: loginOnly }),
    ...(ordinaryUsageAllowed !== undefined && {
      ordinaryUsageAllowed: useSample && recovering ? true : ordinaryUsageAllowed,
    }) };
  const version = row?.version ?? 0;
  return { account, changes: { rows: [{ ref, expectedVersion: version, next: { version: version + 1, value } }] } };
}
