import { useCallback, useEffect, useRef, useState } from 'react';
import type { CommandError, WorldAddress, RoleSummary } from '@rawdesk/contracts/base';
import type { RoundBinding } from '@rawdesk/contracts/round';
import type { OwnerApi } from '../preload/owner.js';
import { Budget, type AccountUse } from './Budget.js';
import { errorMessage, type Locale } from './errors.js';
import { companyKey } from './names.js';
import { loadWorkers, type WorkApi } from './work/Workers.js';

const words = {
  zh: {
    loading: '正在读取在用的账号…', partial: '有岗位或 Worker 的状态没读出来，下面列的账号可能不全：', retry: '重新读取',
    unknown: '有岗位或 Worker 的状态没读出来，不知道本业务用过哪些账号，所以下面没有列账号额度账：',
  },
  en: {
    loading: 'Reading the accounts in use…', partial: 'Some role or worker status could not be read, so the accounts below may be incomplete:', retry: 'Read again',
    unknown: 'Some role or worker status could not be read, so the accounts this business used are not known and no account window is listed below:',
  },
};

// The accounts a business's rounds ran on, in the order first seen, each with every window its rounds were bound to.
// A role keeps its latest attempt after the round ends, so an account shows while no round is running.
export function accountsInUse(bindings: readonly (RoundBinding | undefined)[], businessId: string): AccountUse[] {
  const accounts = new Map<string, Set<string>>();
  for (const binding of bindings) {
    if (!binding || binding.scope !== 'node' || binding.scopeId !== businessId) continue;
    const windows = accounts.get(binding.accountRef) ?? new Set<string>();
    for (const windowId of binding.accountWindowIds) windows.add(windowId);
    accounts.set(binding.accountRef, windows);
  }
  return [...accounts].map(([accountRef, windows]) => ({ accountRef, windowIds: [...windows] }));
}

// Reads every role's status and the worker list. A failed read is reported with the accounts from the reads that worked.
export async function readAccounts(work: WorkApi, company: WorldAddress, roles: readonly RoleSummary[], businessId: string)
  : Promise<{ accounts: AccountUse[]; error?: CommandError }> {
  const [workers, ...statuses] = await Promise.all([
    loadWorkers(work, company),
    ...roles.map(role => work.query({ method: 'occupancy.status', target: role.address, params: {} })),
  ]);
  const bindings = [
    ...statuses.map(status => status.ok ? status.value.attempt?.binding : undefined),
    ...(workers!.ok ? workers!.value.map(view => view.occupancy.attempt?.binding) : []),
  ];
  const accounts = accountsInUse(bindings, businessId);
  const failed = [workers!, ...statuses].find(outcome => !outcome.ok);
  return failed && !failed.ok ? { accounts, error: failed.error } : { accounts };
}

export interface AccountsRead {
  // The company and business the read was for.
  key: string;
  accounts: AccountUse[];
  error?: CommandError;
}

export const budgetTargetKey = (company: WorldAddress, businessId: string) => JSON.stringify([companyKey(company), businessId]);

// A read for another company or business is not shown: the page reads again and shows nothing until then.
export const readFor = (read: AccountsRead | undefined, key: string) => read?.key === key ? read : undefined;

// The accounts the ledger lists. With a failed status read and no account found, it is not known whether anything ran,
// so no account line is shown at all; the error above says why.
export const listedAccounts = (read: AccountsRead) => read.error !== undefined && read.accounts.length === 0 ? undefined : read.accounts;

// Only the latest request's answer is taken. An earlier one arriving later is dropped, and so is any after stop().
export function latestOnly() {
  let run = 0;
  return {
    start() {
      const mine = ++run;
      return () => mine === run;
    },
    stop() {
      run += 1;
    },
  };
}

// The owner's budget page for one business: its ledger, the company ledger and the windows of the accounts in use.
export function BusinessBudget({ owner, work, company, roles, businessId, locale }: {
  owner: OwnerApi; work: WorkApi; company: WorldAddress; roles: readonly RoleSummary[]; businessId: string; locale: Locale;
}) {
  const text = words[locale];
  const key = budgetTargetKey(company, businessId);
  const [stored, setStored] = useState<AccountsRead>();
  const read = readFor(stored, key);
  const gate = useRef(latestOnly()).current;

  const load = useCallback(async () => {
    const latest = gate.start();
    const found = await readAccounts(work, company, roles, businessId);
    if (latest()) setStored({ key: budgetTargetKey(company, businessId), ...found });
  }, [gate, work, company, roles, businessId]);

  useEffect(() => {
    void load();
    return gate.stop;
  }, [gate, load]);

  const error = read?.error;

  return (
    <>
      {error && (
        <p role="alert">
          {read!.accounts.length === 0 ? text.unknown : text.partial} {errorMessage(error, locale)} <button type="button" onClick={() => void load()}>{text.retry}</button>
        </p>
      )}
      {read === undefined ? <p>{text.loading}</p>
        : <Budget api={owner} source={{ company, params: { scope: 'node', worldId: company.worldId, scopeId: businessId } }} accounts={listedAccounts(read)} locale={locale} />}
    </>
  );
}
