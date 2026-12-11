import { isDeepStrictEqual } from 'node:util';
import type { WorldAddress, RequestEnvelope } from '@rawdesk/contracts/base';
import type { ApplySettingsParams, ScopeGrant, SettingsChange, SettingsReceipt } from '@rawdesk/contracts/owner';
import { sameSettingsTarget } from '@rawdesk/contracts/owner';
import { getValidator } from '@rawdesk/contracts/owner/validate';
import type { NotificationSettings } from '@rawdesk/contracts/collaboration';
import { rules, rulesTargetId, setRules } from '@rawdesk/approvals/decision';
import { limitTarget, readLedger } from '@rawdesk/budget/limits';
import { configureNotifications, fullSettings, notificationStatus } from '@rawdesk/owner-inbox/notifications';
import { credentialRef, credentialValueVersion, setCredential } from '@rawdesk/privacy/credential';
import { grantRef, grantTargetId } from '@rawdesk/privacy/grant';
import { grantChanges, OwnerDenial, settingsWrite, type RegisteredOwnerControl, type SettingDecision } from './owner-authorize.js';
import { accountingLimitChanges, type AccountUnits } from './pricing-ports.js';
import type { BudgetPort } from './round-ports.js';
import type { AuthenticatedCaller, DomainChanges, TransactionPort, TransactionReader, VersionedRow } from './ports.js';

type Save = RequestEnvelope<'owner.applySettings', WorldAddress, ApplySettingsParams>;
type Budget = Pick<BudgetPort, 'setLimit'>;
// The grants of a credential in this world, read in the same transaction. Removing a credential turns them off.
export type CredentialGrants = (tx: TransactionReader, credentialRef: string) => readonly ScopeGrant[];

function checkPrevious(item: SettingsChange, version: number, before: unknown) {
  if (item.expectedVersion !== version) throw new OwnerDenial('WRITE_CONFLICT', 'expectedVersion');
  if (!isDeepStrictEqual(item.before, before)) throw new OwnerDenial('WRITE_CONFLICT', 'before');
}

function applyItem(tx: TransactionReader, command: Save, item: SettingsChange, decisionId: string, budget: Budget, units: AccountUnits,
  grantsOf: CredentialGrants, now: () => number) {
  const { method, params, expectedVersion } = item;
  const decision = (targetId: string): SettingDecision => ({
    operation: method, commandId: command.commandId, decisionId, targetId, targetVersion: expectedVersion,
  });
  switch (method) {
    case 'budget.setLimit': {
      const limit = params.limit!;
      const previous = readLedger(tx, limit.scope).value;
      const before = { scope: limit.scope, limit: previous.limit ?? (item.before.limit?.limit === 'unlimited' ? 'unlimited' : null),
        ...(limit.scope.kind === 'accountCredits' && (previous.creditsEnabled || item.before.limit?.creditsEnabled !== undefined) &&
          { creditsEnabled: previous.creditsEnabled ?? false }) };
      checkPrevious(item, previous.limitVersion, { limit: before });
      return { version: expectedVersion + 1,
        changes: accountingLimitChanges(tx, limit, decision(limitTarget(limit.scope).targetId), budget, units) };
    }
    case 'approvals.setRules': {
      const previous = rules(tx);
      checkPrevious(item, previous.version, { rules: previous.rules });
      const change = setRules(tx, { ...command, method, expectedVersion, params: { rules: params.rules! } },
        decision(rulesTargetId(tx.world)));
      return { version: change.result.version, changes: change.changes };
    }
    case 'privacy.setGrant': {
      const grant = params.grant!;
      const row = tx.readRow(grantRef(grant));
      // Target equality was checked before the write, including the default resource kind.
      checkPrevious(item, row?.version ?? 0, { grant: { ...item.before.grant!, granted: row?.value.granted === true } });
      return { version: expectedVersion + 1, changes: grantChanges(tx, grant, decision(grantTargetId(grant))) };
    }
    case 'privacy.setCredential': {
      const credential = params.credential!;
      const row = tx.readRow(credentialRef(tx.world.worldId, credential.credentialRef));
      checkPrevious(item, row?.version ?? 0, { credential: { worldId: tx.world.worldId, credentialRef: credential.credentialRef,
        valueVersion: credentialValueVersion(tx, credential.credentialRef) } });
      const change = setCredential(tx, credential, grantsOf(tx, credential.credentialRef), decisionId, now());
      return { version: change.version, changes: { rows: change.rows } };
    }
    case 'notifications.configure': {
      const before = item.before as NotificationSettings;
      const next = params as NotificationSettings;
      if ((next.events !== undefined && before.events === undefined) ||
          (next.mutedRoles !== undefined && before.mutedRoles === undefined)) {
        throw new OwnerDenial('INVALID_ARGUMENT', 'before');
      }
      const previous = notificationStatus(tx);
      // An older caller that omits events and mutedRoles in both before and params leaves them unchanged.
      checkPrevious({ ...item, before: fullSettings(before, previous.settings) }, previous.version, previous.settings);
      const { result, rows } = configureNotifications(tx, next);
      return { version: result.version, changes: { rows } };
    }
  }
}

export function executeSettings(writer: TransactionPort, command: Save, caller: AuthenticatedCaller,
  control: RegisteredOwnerControl | undefined, budget: Budget, units: AccountUnits, grantsOf: CredentialGrants = () => [], now = Date.now) {
  const { changes, desktop, proof } = command.params;
  const needsPresence = changes.findIndex(item => item.method === 'approvals.setRules' || item.method === 'privacy.setGrant' ||
    item.method === 'privacy.setCredential' ||
    (item.method === 'budget.setLimit' && !desktop));
  const authority = needsPresence >= 0 || proof ? 'presence' : desktop ? 'desktop' : 'local';
  const target = { targetId: 'owner.settings:' + command.target.worldId };
  return settingsWrite<SettingsReceipt>(writer, command, caller, control, target, authority, (tx, decisionId) => {
    const rows: NonNullable<DomainChanges['rows']>[number][] = [];
    const events: NonNullable<DomainChanges['events']>[number][] = [];
    const outbox: NonNullable<DomainChanges['outbox']>[number][] = [];
    const versions: number[] = [];
    const staged = new Map<string, VersionedRow>();
    const view: TransactionReader = { ...tx, readRow: ref => staged.get(JSON.stringify([ref.domain, ref.id])) ?? tx.readRow(ref) };
    // Grants staged earlier in this save count too, so a grant turned on and its credential removed in one save end up off.
    const stagedGrants: CredentialGrants = (_reader, ref) => {
      const byId = new Map(grantsOf(tx, ref).map(grant => [grantRef(grant).id, grant]));
      for (const [key, row] of staged) {
        const [domain, id] = JSON.parse(key) as [string, string];
        if (domain === 'privacy.grant' && row.value.credentialRef === ref) byId.set(id, row.value as ScopeGrant);
      }
      return [...byId.values()];
    };
    for (const [index, item] of changes.entries()) {
      const location = 'params.changes[' + index + ']';
      if (!getValidator('#/definitions/SettingsChange')(item) || !sameSettingsTarget(item, tx.world.worldId)) throw new OwnerDenial('INVALID_ARGUMENT', location);
      try {
        const result = applyItem(view, command, item, decisionId, budget, units, stagedGrants, now);
        const edit: DomainChanges = result.changes;
        for (const row of edit.rows ?? []) {
          rows.push(row);
          staged.set(JSON.stringify([row.ref.domain, row.ref.id]), row.next);
        }
        events.push(...edit.events ?? []);
        outbox.push(...edit.outbox ?? []);
        versions.push(result.version);
      } catch (error) {
        if (error instanceof Error && 'code' in error && 'location' in error) {
          const { code } = error;
          if (code === 'WRITE_CONFLICT' || code === 'INVALID_ARGUMENT' || code === 'ACCESS_DENIED' || code === 'INSTANCE_MISMATCH')
            throw new OwnerDenial(code, location + '.' + error.location);
        }
        throw error;
      }
    }
    return { result: { versions, ...(authority !== 'local' && { decisionId }) }, changes: { rows, events, outbox } };
  }, Date.now, needsPresence >= 0 ? 'params.changes[' + needsPresence + '].proof' : undefined);
}
