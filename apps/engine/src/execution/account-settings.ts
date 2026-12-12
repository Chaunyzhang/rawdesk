import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkHarnessCaller, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { AuthenticatedCaller, TransactionPort, TransactionReader } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, sameInstance } from '@rawdesk/command-runtime/session-caller';
import type { AccountState } from '@rawdesk/contracts/driver';
import type { AccountSettings, AccountSettingsChange, LocalAgent, SwitchAccount } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { localFailure } from '@rawdesk/device-transport/local';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { loginLock } from '@rawdesk/process-platform/login-lock';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { automaticSince, refreshExecutionConfig } from './account-config.js';
import { grant, nativeLogin, privateRead, privateWrite, sameLogin, selectLogin, verifiedLogin, type NativeLogin, type Probe } from './agy-login.js';
import { broker } from './broker.js';

type Driver = SwitchAccount['driverId'];
export type SavedLogin = { id: string; contents: string; email?: string; usage: AccountState; resetAt?: number | undefined };
export type Settings = {
  selectedAt?: number;
  automaticFrom?: { id: string; since: number };
  order: Partial<Record<Driver, string[]>>;
  paused: string[];
  agy: SavedLogin[];
  current?: string;
};

export function accountStorage(options: Start, native: NativeLogin = nativeLogin(), lockDirectory?: string) {
  const path = join(options.endpoint.instanceRoot, 'agent-accounts', 'settings.json');
  const probe: Probe = () => broker(options, { localAgents: 'verifyAgy' }, AbortSignal.timeout(12000));
  return {
    native, probe,
    lock: (mode: 'settings' | 'switch') => loginLock(mode, lockDirectory),
    async load(): Promise<Settings> {
      const data = await privateRead(path, 16 * 1024 * 1024);
      if (data === undefined) return { order: {}, paused: [], agy: [] };
      try { return JSON.parse(data); } catch { throw Error('Invalid account settings'); }
    },
    save: (settings: Settings) => privateWrite(path, JSON.stringify(settings)),
  };
}
export type AccountStorage = ReturnType<typeof accountStorage>;

export function ordered<T extends { id: string }>(list: T[], order: string[] = []) {
  const rank = new Map(order.map((id, index) => [id, index]));
  return list.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
}

export function profiles(root: string, tx: TransactionReader, driverId: Driver) {
  const doc = refreshExecutionConfig(root).document;
  const result = new Map<string, { id: string; agent: LocalAgent }>();
  for (const agent of [...doc?.localAgents ?? [], ...doc?.alternateAgents ?? []]) {
    const registration = agent.registration;
    if (registration.driverId !== driverId || registration.authMode !== 'subscription' ||
        !sameInstance(tx.world, registration.execution)) continue;
    const account = registerAccount(tx, registration);
    if (account.pending) continue;
    const id = account.result.accountRef;
    if (!result.has(id)) result.set(id, { id, agent });
  }
  return [...result.values()];
}

export function usage(id: string, state: AccountState): AccountState {
  return { ...state, accountRef: id, ...(state.windows && { windows: state.windows.map(w => ({ ...w, accountRef: id })) }) };
}

function view(root: string, tx: TransactionReader, settings: Settings): AccountSettings {
  const accounts: SwitchAccount[] = [];
  const { order, paused } = settings;
  for (const driverId of ['claude', 'codex'] as const) {
    for (const { id, agent } of ordered(profiles(root, tx, driverId), order[driverId])) {
      accounts.push({ driverId, id, configRef: agent.registration.configRef, paused: paused.includes(id), ...(agent.observation && { usage: usage(id, agent.observation) }) });
    }
  }
  for (const { id, email, usage: reading } of ordered([...settings.agy], order.agy)) {
    accounts.push({ driverId: 'agy', id, paused: paused.includes(id), current: id === settings.current,
      ...(email && { email }), usage: usage(id, reading) });
  }
  return { automaticAccountSwitching: automaticSince(root) !== undefined, accounts };
}

export async function accountSettings(options: Start, tx: TransactionReader, store = accountStorage(options)) {
  const settings = await store.load();
  if (settings.agy.length) {
    delete settings.current;
    const snapshot = await store.native.snapshot();
    const current = settings.agy.find(item => snapshot.contents && sameLogin(item.contents, snapshot.contents));
    if (current) {
      settings.current = current.id;
      const reading = await verifiedLogin(store.native, store.probe, snapshot.contents!, current.email).catch(() => undefined);
      current.usage = reading?.usage ?? { state: 'unknown', accountRef: current.id };
    }
  }
  return view(options.endpoint.instanceRoot, tx, settings);
}

async function changeLogin(store: AccountStorage, settings: Settings, params: AccountSettingsChange, commandId: string) {
  const before = await store.native.snapshot();
  const current = settings.agy.find(item => before.contents && sameLogin(item.contents, before.contents));
  if (current) {
    current.contents = before.contents!;
    settings.current = current.id;
  } else delete settings.current;
  if (params.action !== 'deleteAgy' || params.id === settings.automaticFrom?.id) delete settings.automaticFrom;
  if (params.action === 'saveAgy') {
    if (!before.contents) throw localFailure('INVALID_ARGUMENT', commandId, 'agy.loginRequired');
    const verified = await verifiedLogin(store.native, store.probe, before.contents);
    const saved = current ?? settings.agy.find(item => verified.email && item.email === verified.email);
    const id = saved?.id ?? randomUUID();
    if (saved) Object.assign(saved, verified);
    else settings.agy.push({ ...verified, id });
    settings.current = id;
    settings.selectedAt = Date.now();
  } else {
    const target = settings.agy.find(item => item.id === params.id);
    if (!target) throw localFailure('NOT_FOUND', commandId, 'params.id');
    if (params.action === 'deleteAgy') {
      if (before.uncertain) throw Error('Ambiguous login storage');
      if (target === current || before.contents && target.email && grant(before.contents).email === target.email) throw { ...localFailure('INVALID_ARGUMENT', commandId, 'agy.currentAccount'), hint: '无法删除当前账号' };
      settings.agy = settings.agy.filter(item => item !== target);
      settings.paused = settings.paused.filter(id => id !== target.id);
      if (settings.order.agy) settings.order.agy = settings.order.agy.filter(id => id !== target.id);
    } else {
      return selectLogin(store.native, store.probe, before, target, async verified => {
        Object.assign(target, verified);
        settings.current = target.id;
        settings.selectedAt = Date.now();
        await store.save(settings);
      });
    }
  }
  await store.save(settings);
}

export function configureAccounts(options: Start, writer: TransactionPort, commit: Commit, changed: () => void,
  store = accountStorage(options)) {
  const root = options.endpoint.instanceRoot;
  return async (wire: WireCommandEnvelope, caller: AuthenticatedCaller) => {
    const request = wire as HarnessRequest<'agents.configureAccounts'>;
    const denied = checkHarnessCaller(request, caller);
    if (denied) throw localFailure(denied, wire.commandId);
    if (wire.method !== 'agents.configureAccounts' || !getValidator('#')(wire)) throw localFailure('INVALID_ARGUMENT', wire.commandId);
    const unlock = store.lock('settings');
    if (!unlock) throw localFailure('WRITE_CONFLICT', wire.commandId, 'agents.settingsBusy');
    const { commandId, params } = request;
    try {
      const replay = commit('agents.checkSettings', tx => {
        checkSessionWrite(tx, wire, caller);
        return tx.findReceipt({ worldId: tx.world.worldId,
          sourceDeviceId: caller.source.deviceId, principal: caller.principal, subjectId: caller.subjectId,
          sourceGeneration: caller.sourceGeneration, commandId });
      }, caller);
      const settings = await store.load();
      if (!replay) {
        if (params.action === 'automatic') {
          const since = params.enabled ? automaticSince(root) ?? Date.now() : 0;
          await privateWrite(join(root, 'agent-accounts', 'automatic'), String(since));
        } else if (params.action === 'order' || params.action === 'pause') {
          const driver = params.driverId!;
          const ids = commit('agents.accountOrder', tx => view(root, tx, settings).accounts.filter(a => a.driverId === driver).map(a => a.id));
          if (params.action === 'order') {
            if (params.ids!.length !== ids.length || params.ids!.some(id => !ids.includes(id)))
              throw localFailure('INVALID_ARGUMENT', commandId, 'params.ids');
            settings.order[driver] = params.ids!;
          } else {
            if (!ids.includes(params.id!)) throw localFailure('NOT_FOUND', commandId, 'params.id');
            settings.paused = settings.paused.filter(id => id !== params.id);
            if (params.paused) settings.paused.push(params.id!);
          }
          await store.save(settings);
        } else {
          await changeLogin(store, settings, params, commandId);
          changed();
        }
      }
      return execute(writer, request, caller, { decide: tx => ({ status: 'applied', changes: {}, result: view(root, tx, settings) }) });
    } catch (error) {
      if (error && typeof error === 'object' && 'error' in error) throw error;
      throw localFailure('EFFECT_UNKNOWN', commandId, 'agents.accountSettings');
    } finally { unlock(); }
  };
}
