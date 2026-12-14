import { realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { AccountState } from '@rawdesk/contracts/driver';
import type { SwitchAccount } from '@rawdesk/contracts/harness';
import { accountBindingChange, inheritedBindingRef, registerAccount } from '@rawdesk/occupancy/accounts';
import { observeAccountStatus, readAccountStatus } from '@rawdesk/occupancy/account-status';
import { currentRef, placementRef } from '@rawdesk/occupancy/attempt';
import { organizationObject } from '@rawdesk/organization/relations';
import { isClosedWorker } from '@rawdesk/organization/workers';
import { record } from '@rawdesk/owner-inbox/item';
import { clearReminder, organizationName } from '@rawdesk/owner-inbox/system-messages';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { automaticSince, explicitProfile } from './account-config.js';
import { accountStorage, ordered, profiles, usage, type AccountStorage, type Settings } from './account-settings.js';
import { sameLogin, selectLogin } from './agy-login.js';
import { releaseDispatchRetries } from './dispatch-retry.js';
import { roleAgent, type AppointedRoleInput } from './role-agent.js';
import { sessionResources } from './subagent-reports.js';
import { intentRef, put, type MailIntent } from './wake.js';

type Pending = { role: RoleAddress; driverId: SwitchAccount['driverId']; attemptId: string;
  accountRef: string; startedAt?: number; failedAtMs: number; retryAtMs?: number };
const pendingRef = (id: string) => ({ domain: 'execution.pendingAccountSwitch', id });

function available(state: AccountState, now: number) {
  return state.state === 'available' || state.state === 'exhausted' && !!state.retryAtMs && state.retryAtMs <= now;
}

function onward<T extends { id: string }>(accounts: T[], from: string, settings: Settings, driver: Pending['driverId']) {
  const list = ordered(accounts, settings.order[driver]);
  const index = list.findIndex(item => item.id === from);
  if (index < 0) return [];
  return [...list.slice(index + 1), ...list.slice(0, index)].filter(item => !settings.paused.includes(item.id));
}

function current(tx: WriteTransaction, request: Pending) {
  const { role, attemptId, accountRef, driverId } = request;
  const seat = tx.readRow(currentRef(role))?.value;
  const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
  const appointment = (intent?.roleInput as AppointedRoleInput | undefined)?.appointment;
  const binding = roleAgent(tx, role, appointment?.scope);
  const info = organizationObject(tx, { kind: 'role', id: role.roleId });
  if (!info || info.archived || !intent || !appointment || appointment.version !== binding.version || seat?.attemptId !== attemptId || seat.sessionId !== intent.round.sessionId ||
      tx.readRow(placementRef(role))?.value.state === 'pendingHandoff' || isClosedWorker(tx, role) ||
      binding.source !== 'explicit' || binding.account.accountRef !== accountRef ||
      binding.agent?.driverId !== driverId || tx.readRow(pendingRef(role.roleId))?.value.attemptId !== attemptId) return;
  return { binding, intent };
}

function discard(tx: WriteTransaction, request: Pending) {
  const ref = pendingRef(request.role.roleId), row = tx.readRow(ref);
  if (row?.value.attemptId === request.attemptId) tx.apply({ deletes: [{ ref, expectedVersion: row.version }] });
}

function publish(db: DatabaseSync, tx: WriteTransaction, request: Pending, intent: MailIntent,
  from: string, to: string, now: number, fromLabel = from, toLabel = to) {
  const { role, attemptId, driverId, accountRef } = request;
  const kind = 'execution.accountSwitched';
  const itemId = JSON.stringify([kind, attemptId]);
  const name = organizationName(tx, 'role', role.roleId) ?? role.roleId;
  const selected = roleAgent(tx, role, (intent.roleInput as AppointedRoleInput).appointment!.scope);
  const details = { driverId, from, to, attemptId, reason: 'quotaExhausted', conversationId: intent.conversationId };
  tx.apply(record(tx, { ...selected.selectionScope, itemId, sourceId: attemptId, sourceRole: role,
    visibility: 'owner', conversationId: intent.conversationId, status: 'resolved', kind, details,
    body: name + ' · 额度用完，自动换账号 · ' + fromLabel + ' → ' + toLabel }));
  const quota = 'execution.ACCOUNT_QUOTA_EXHAUSTED';
  tx.apply({ rows: clearReminder(tx, JSON.stringify([quota, 'account', accountRef]), quota) });
  // Only this exact binding may resume across a login change. The process is
  // always replaced, including agy where the shared slot keeps its accountRef.
  put(tx, { domain: 'execution.switchResume', id: role.roleId }, { itemId, sessionId: intent.round.sessionId,
    accountRef: selected.selection!.accountRef, bindingVersion: selected.version, attemptId });
  discard(tx, request);
  releaseDispatchRetries(db, tx, now, undefined, role.roleId);
}

function directory(path: string) {
  try { return realpathSync(path); } catch { return path; }
}

function switchProfile(db: DatabaseSync, tx: WriteTransaction, root: string, request: Pending, settings: Settings, now: number) {
  const live = current(tx, request);
  if (!live) return;
  const { binding: prior, intent } = live;
  const { driverId, accountRef } = request;
  const accounts = profiles(root, tx, driverId);
  const source = accounts.find(item => item.id === accountRef);
  if (!source) return;
  for (const { id, agent } of onward(accounts, accountRef, settings, driverId)) {
    if (!agent.authenticated || agent.state !== 'available' || directory(agent.configDir) === directory(source.agent.configDir)) continue;
    const status = readAccountStatus(tx, id);
    if (status.state !== 'unknown' && !available(status, now) &&
        (status.observedAtMs ?? 0) >= (agent.observation?.observedAtMs ?? 0)) continue;
    const registration = registerAccount(tx, agent.registration);
    const binding = prior.binding;
    const selection = { ...binding.selection, accountRef: id };
    const profile = explicitProfile(root, registration.result, selection);
    if (!profile || profile.configDir !== agent.configDir || profile.executable !== agent.executable) continue;
    tx.apply(registration.changes);
    const version = binding.version + 1;
    tx.apply(accountBindingChange({ ...binding, selection, version, occupancyGeneration: intent.round.occupancyGeneration }));
    if (prior.provenance === 'inherited') put(tx, inheritedBindingRef(request.role, binding.scope), { bindingVersion: version });
    publish(db, tx, request, intent, accountRef, id, now, source.agent.registration.configRef, agent.registration.configRef);
    return;
  }
}

async function switchAgy(db: DatabaseSync, commit: Commit, request: Pending, settings: Settings,
  store: AccountStorage, now: number, active: () => boolean) {
  if (settings.agy.length < 2) return;
  const unlock = store.lock('switch');
  if (!unlock) return 'waiting';
  try {
    const before = await store.native.snapshot();
    const source = settings.agy.find(item => before.contents && sameLogin(before.contents, item.contents));
    if (!source || source.id !== settings.current || !request.startedAt) return;
    // Multiple roles can finish against the same grant. Reuse the first
    // successful cut, never apply the old failure to its replacement.
    if ((settings.selectedAt ?? 0) > request.startedAt) {
      const previous = settings.automaticFrom;
      const from = previous && settings.agy.find(item => item.id === previous.id);
      if (previous && from && request.startedAt >= previous.since && available(source.usage, now) && active()) {
        commit('agents.joinSwitch', tx => {
          const live = current(tx, request);
          if (live) publish(db, tx, request, live.intent, from.id, source.id, now, from.email, source.email);
        });
      }
      return;
    }
    source.contents = before.contents!;
    const retryAtMs = request.retryAtMs ?? (source.resetAt && source.resetAt > now ? source.resetAt : undefined);
    source.usage = { state: 'exhausted', accountRef: source.id, observedAtMs: request.failedAtMs,
      sourceRef: request.attemptId, ...(retryAtMs && { retryAtMs }) };
    for (const next of onward([...settings.agy], source.id, settings, 'agy')) {
      if (!available(next.usage, now)) continue;
      const switched = await selectLogin(store.native, store.probe, before, next, async reading => {
        if (!available(reading.usage, now)) throw Error('Unavailable subscription');
        if (!active() || !commit('agents.checkSwitch', tx => current(tx, request))) throw Error('Selection changed');
        Object.assign(next, reading);
        await store.save({ ...settings, current: next.id, selectedAt: Date.now(),
          automaticFrom: { id: source.id, since: settings.selectedAt ?? 0 } });
        try {
          if (!active()) throw Error('Writer replaced');
          commit('agents.switchAccount', tx => {
            const live = current(tx, request);
            if (!live) throw Error('Selection changed');
            tx.apply(observeAccountStatus(tx, usage(request.accountRef, reading.usage), true).changes);
            publish(db, tx, request, live.intent, source.id, next.id, now, source.email, next.email);
          });
        } catch (error) { await store.save(settings); throw error; }
        return true;
      }).catch(() => false);
      if (switched) return 'switched';
      if (!active()) return;
      const restored = await store.native.snapshot();
      if (restored.contents !== before.contents) return;
    }
    await store.save(settings);
  } finally { unlock(); }
}

// Durable intents are produced only by a verified terminal. A busy machine
// leaves its intent pending; it never interrupts a round or copies a prompt.
export async function switchAfterQuota(options: Start, db: DatabaseSync, commit: Commit, active: () => boolean,
  now: number, store = accountStorage(options)) {
  const pending = db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.pendingAccountSwitch' ORDER BY commit_sequence").all();
  let waiting = false;
  let refresh = false;
  for (const row of pending) {
    if (!active()) break;
    const request = JSON.parse(String(row.value_json)) as Pending;
    const done = () => { if (active()) commit('agents.finishSwitch', tx => discard(tx, request)); };
    const unlock = store.lock('settings');
    if (!unlock) { waiting = true; break; }
    try {
      const settings = await store.load();
      if (!active()) break;
      const enabledAt = automaticSince(options.endpoint.instanceRoot);
      if (enabledAt === undefined || enabledAt > request.failedAtMs ||
          request.retryAtMs && request.retryAtMs <= now) { done(); continue; }
      const live = commit('agents.checkSwitch', tx => current(tx, request));
      if (!live) { done(); continue; }
      if (sessionResources(db, live.intent.round.sessionId).length) { waiting = true; continue; }
      if (request.driverId === 'agy') {
        const outcome = await switchAgy(db, commit, request, settings, store, now, active);
        if (outcome === 'waiting') { waiting = true; continue; }
        if (outcome === 'switched') refresh = true;
      } else {
        commit('agents.switchAccount', tx => switchProfile(db, tx, options.endpoint.instanceRoot, request, settings, now));
      }
      done();
    } catch {
      // The regular quota receipt and retry remain authoritative on failure.
      done();
    } finally { unlock(); }
  }
  if (refresh) await store.refresh();
  return waiting;
}
