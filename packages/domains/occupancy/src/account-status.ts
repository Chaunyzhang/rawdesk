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

export function observeAccountStatus(tx: Reader, observed: AccountState, authenticated?: boolean) {
  if (!getValidator('#/definitions/AccountState')(observed) ||
      observed.windows?.some(window => window.accountRef !== observed.accountRef) ||
      new Set(observed.windows?.map(window => window.windowId)).size !== (observed.windows?.length ?? 0))
    throw new Error('Invalid account observation');
  const ref = accountStatusRef(observed.accountRef);
  const row = tx.readRow(ref);
  const previous = publicStatus(observed.accountRef, row?.value);
  if ((observed.observedAtMs ?? -1) < (previous.observedAtMs ?? -1) ||
      observed.sourceRef && observed.sourceRef === previous.sourceRef && equal(previous, observed)) {
    return { account: previous, changes: { rows: [] } };
  }
  const version = row?.version ?? 0;
  const value = { ...observed, ...(authenticated !== undefined && { authenticated }) };
  return { account: observed, changes: { rows: [{ ref, expectedVersion: version, next: { version: version + 1, value } }] } };
}
