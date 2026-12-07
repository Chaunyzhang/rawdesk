import { BroadcastChannel } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import { discoveryObservation, observeDiscoveredLogin } from './account-recovery.js';
import { isDeepStrictEqual } from 'node:util';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkHarnessCaller, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import { workScope } from '@rawdesk/command-runtime/assignment-commands';
import type { AuthenticatedCaller, TransactionPort, TransactionReader } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite } from '@rawdesk/command-runtime/session-caller';
import { readExecutionScope, type CompanyAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { localAgentNames, officialLogin, type AccountBinding, type AgentBindings, type AgentRef, type AgentScanTime, type AgentStatus,
  type LocalAgent, type LocalAgentList, type RegisteredAccount } from '@rawdesk/contracts/harness';
import { localFailure } from '@rawdesk/device-transport/local';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { readRegisteredAccount, readAgentBinding, registerAccount, sameAgent } from '@rawdesk/occupancy/accounts';
import { observeAccountStatus, readAccountStatus } from '@rawdesk/occupancy/account-status';
import { organizationObject } from '@rawdesk/organization/relations';
import type { CompanySnapshot } from '@rawdesk/sqlite-store/read-worker';
import type { EngineAssembly } from '../server.js';
import type { Start } from '../runtime/writer-config.js';
import type { Commit } from '../runtime/writer-commands.js';
import { installedAgent, discoveredLogin, refreshExecutionConfig, defaultLogin, explicitProfile, legacyLogin, readLegacyExecutionConfig, watchRoundProfiles } from './account-config.js';
import { roleAgent } from './role-agent.js';
import { nextMailSelection } from './wake.js';
import { broker, BrokerNotConnected } from './broker.js';

export function companyAgentProfiles(options: Start, db: DatabaseSync, commit: Commit,
  active: () => boolean, changed: () => void) {
  const root = options.endpoint.instanceRoot;
  const bindings = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.accountBinding'");
  const accounts = db.prepare("SELECT id FROM current_rows WHERE domain='occupancy.account'");
  function update(configChanged: boolean) {
    if (!active()) return false;
    try {
      const before = watermark(db);
      commit('agents.refreshLogins', tx => {
        const placements = new Map<string, Pick<AccountBinding, 'role' | 'scope'>>();
        const roles = new Map<string, AccountBinding['role']>();
        for (const row of bindings.iterate()) {
          const binding = JSON.parse(String(row.value_json)) as AccountBinding;
          placements.set(binding.selection.accountRef, binding);
          roles.set(binding.role.roleId, binding.role);
        }
        // An appointment can serve mail outside its home business. Use the same
        // role and work scope as prepareRound when attributing that login's notice.
        for (const role of roles.values()) {
          const mail = nextMailSelection(db, tx, role);
          if (!mail) continue;
          const agent = roleAgent(tx, role, mail.scope, readLegacyExecutionConfig(root), true);
          if (agent.source === 'explicit') placements.set(agent.account.accountRef, { role, scope: mail.scope });
        }
        for (const { id } of accounts.all()) {
          const login = readRegisteredAccount(tx, String(id));
          if (!login || login.suspectedIdentitySourceRef) continue;
          const binding = placements.get(String(id));
          observeDiscoveredLogin(tx, root, login.account, binding?.role,
            binding && readExecutionScope(tx.company.companyId, binding.scope));
        }
      });
      return configChanged || watermark(db) !== before;
    } catch (error) {
      if ((error as { code?: string })?.code !== 'WRITE_CONFLICT') console.error('Agent login refresh', error);
      return false;
    }
  }
  return watchRoundProfiles(root, new BroadcastChannel('execution-config/' + options.launch), changed, update);
}

export function rescanAgents(options: Start, writer: TransactionPort, commit: Commit, profilesChanged: () => void) {
  return async (wire: WireCommandEnvelope, caller: AuthenticatedCaller) => {
    const error = checkHarnessCaller(wire as HarnessRequest<'agents.rescan'>, caller);
    if (error) throw localFailure(error, wire.commandId);
    const replay = commit('agents.checkRescan', tx => {
      checkSessionWrite(tx, wire, caller);
      return tx.findReceipt({ companyId: tx.company.companyId, sourceDeviceId: caller.source.deviceId,
        principal: caller.principal, subjectId: caller.subjectId, sourceGeneration: caller.sourceGeneration, commandId: wire.commandId });
    }, caller);
    let result: AgentScanTime | undefined;
    if (!replay) {
      try { result = await broker<AgentScanTime>(options, { localAgents: 'rescan' }); }
      catch (error) {
        if (error instanceof BrokerNotConnected) throw localFailure('HOST_OFFLINE', wire.commandId);
        throw error;
      }
      profilesChanged();
    }
    return execute(writer, wire, caller, { decide() {
      if (!result) throw localFailure('EFFECT_UNKNOWN', wire.commandId);
      return { status: 'applied', changes: {}, result };
    } });
  };
}

const bindingDomains = ['organization.role', 'organization.worker', 'organization.company', 'occupancy.current',
  'organization.inheritedLegacyAgent', 'occupancy.agentBinding', 'occupancy.agentLoginRoute', 'occupancy.accountBinding', 'occupancy.account', 'occupancy.accountConfig'];

function snapshotTx(company: CompanyAddress, page: CompanySnapshot): TransactionReader {
  const byKey = new Map(page.rows.map(({ ref, row }) => [JSON.stringify([ref.domain, ref.id]), row]));
  return { company, commitSequence: page.watermark, findReceipt: () => undefined,
    readRow: ref => byKey.get(JSON.stringify([ref.domain, ref.id])) };
}

export function roleAgentBindings(root: string, company: CompanyAddress, page: CompanySnapshot,
  requestedScope?: HarnessRequest<'agents.bindings'>['params']['scope'], agentView = false): AgentBindings {
  const tx = snapshotTx(company, page);
  const legacy = readLegacyExecutionConfig(root);
  const roles: AgentBindings['roles'] = [];
  for (const { ref } of page.rows) {
    if (ref.domain !== 'organization.role') continue;
    const role = { ...company, roleId: ref.id };
    const info = organizationObject(tx, { kind: 'role', id: ref.id });
    if (!info || info.archived) continue;
    const { current } = occupancyOf(tx, role, false);
    const scope = requestedScope ? readExecutionScope(company.companyId, requestedScope) :
      current?.sessionId && (current.scope || current.businessId) ? readExecutionScope(company.companyId, current) : workScope(tx, {}, role);
    let effective = roleAgent(tx, role, scope, legacy);
    if (!requestedScope && !('binding' in effective) && !('inherited' in effective)) {
      const home = workScope(tx, {}, role);
      if (!isDeepStrictEqual(scope, home)) effective = roleAgent(tx, role, home, legacy);
    }
    const binding = 'binding' in effective ? effective.binding : undefined;
    const selection = binding?.selection ?? (effective.source === 'legacy' ? effective.selection : undefined);
    const saved = agentView && readAgentBinding(tx, role, effective.selectionScope);
    const registered = 'account' in effective ? effective.account.registration : undefined;
    const agent = saved ? saved.agent : registered ? { driverId: registered.driverId, execution: registered.execution } :
      effective.source === 'legacy' ? { driverId: 'claude', execution: effective.execution } : undefined;
    const model = saved ? saved.model : selection?.model;
    roles.push({ ...(agentView && agent && { agent, ...(model !== undefined && { model }) }), role, scope: effective.selectionScope, displayName: info.values.displayName ?? '未命名岗位', source: effective.source,
      ...(!agentView && selection && { selection }), bindingVersion: binding?.version ?? 0,
      occupancyGeneration: current?.sessionId ? Number(current.occupancyGeneration) : 0 });
  }
  return { roles };
}

function catalog(root: string, tx: TransactionReader, agents: LocalAgent[], registered: RegisteredAccount[], bindings: AccountBinding[]): AgentStatus[] {
  const { deviceId, instanceId } = tx.company;
  return Object.entries(localAgentNames).map(([driverId, name]) => {
    const agent: AgentRef = { driverId, execution: { deviceId, instanceId } };
    const installed = agents.find(a => sameAgent(a.registration, agent));
    const accounts = registered.filter(login => sameAgent(login.registration, agent));
    const selected = installed && defaultLogin(root, installed);
    const primary = selected && registerAccount(tx, selected.registration, undefined, selected.legacyLoginRef).result;
    const legacy = installed && legacyLogin(root, installed);
    const alias = legacy && registerAccount(tx, legacy.registration, undefined, legacy.legacyLoginRef).result;
    if (alias && !accounts.some(a => a.accountRef === alias.accountRef)) accounts.push(alias);
    if (primary && !accounts.some(a => a.accountRef === primary.accountRef)) accounts.unshift(primary);
    let state: AgentStatus['state'] = installed?.state ?? 'unavailable';
    const logins = accounts.map(account => {
      const { accountRef: loginRef, registration: { authMode } } = account;
      const scanned = primary?.accountRef === loginRef ? installed : undefined;
      const found = scanned && discoveredLogin(root, account);
      const sample = scanned?.observation;
      const subject = found?.agent.observation?.sourceRef === sample?.sourceRef ? found?.subject : undefined;
      const reading = scanned && discoveryObservation(tx, account, scanned, subject);
      const suspect = reading?.mismatch || readRegisteredAccount(tx, loginRef)?.suspectedIdentitySourceRef;
      const status = suspect ? { accountRef: loginRef, state: 'unknown' as const } :
        reading ? observeAccountStatus(tx, reading.observed, reading.verified).account : readAccountStatus(tx, loginRef);
      if (scanned && scanned.state !== 'unavailable' && (suspect || status.state !== 'unknown' || sample && !reading))
        state = status.state;
      const authenticated = suspect ? undefined : status.state === 'loginRequired' ? false :
        (!sample || reading) ? scanned?.authenticated : undefined;
      const placements = bindings.filter(b => b.selection.accountRef === loginRef).map(({ role, scope }) => ({ role, scope }));
      return { loginRef, authMode, state: status, ...(placements.length && { placements }), ...(authenticated !== undefined && { authenticated }) };
    });
    const login = primary && logins.find(l => l.loginRef === primary.accountRef);
    return { agent, name, installed: !!installed, state, logins, ...(primary && { defaultLoginRef: primary.accountRef }), ...(installed?.version && { version: installed.version }),
      ...(login?.authenticated !== undefined && { authenticated: login.authenticated }),
      ...(!installed ? { reason: '这台设备上没找到这个 Agent。' } : installed.state === state && installed.reason ? { reason: installed.reason } : {}) };
  });
}

async function localInventory(options: Start, signal: AbortSignal, detailed: boolean) {
  type Inventory = Omit<LocalAgentList, 'registered'>;
  if (detailed) {
    try { return await broker<Inventory>(options, { localAgents: 'status' }, signal); }
    catch (error) {
      if ((error as { error?: { code?: string } })?.error?.code !== 'INVALID_ARGUMENT') throw error;
    }
  }
  return broker<Inventory>(options, { localAgents: 'list' }, signal);
}

export function agentReaders(options: Start): NonNullable<EngineAssembly['readers']> {
  return {
    async *'agents.list'(wire, ctx) {
      const request = wire as HarnessRequest<'agents.list'>;
      const error = checkHarnessCaller(request, ctx.caller);
      if (error) throw localFailure(error, wire.commandId);
      const company = ctx.company(request.target.companyId);
      const [inventory, page] = await Promise.all([
        localInventory(options, ctx.signal, !!request.params.view),
        company.read({ domains: request.params.view ? ['occupancy.account', 'occupancy.accountConfig', 'occupancy.accountStatus', 'occupancy.accountBinding', 'occupancy.accountIdentity', 'execution.accountAnchor'] : ['occupancy.account'] }),
      ]);
      if (request.params.view && inventory.agents.some(a => a.observation &&
          installedAgent(options.endpoint.instanceRoot, a.registration)?.observation?.sourceRef !== a.observation.sourceRef))
        refreshExecutionConfig(options.endpoint.instanceRoot);
      const registered = page.rows.filter(r => r.ref.domain === 'occupancy.account').map(({ row }) => row.value as RegisteredAccount);
      const agents = inventory.agents.map(({ observation, ...prior }) => prior);
      yield { scannedAtMs: inventory.scannedAtMs, agents, registered,
        ...(request.params.view && { catalog: catalog(options.endpoint.instanceRoot, snapshotTx(request.target, page), inventory.agents, registered,
          page.rows.filter(r => r.ref.domain === 'occupancy.accountBinding').map(({ row }) => row.value as AccountBinding)) }) } satisfies LocalAgentList;
    },
    async *'agents.login'(wire, ctx) {
      const request = wire as HarnessRequest<'agents.login'>;
      const error = checkHarnessCaller(request, ctx.caller);
      if (error) throw localFailure(error, wire.commandId);
      const { agent, loginRef } = request.params;
      const inventory = await broker<Omit<LocalAgentList, 'registered'>>(options, { localAgents: 'list' }, ctx.signal);
      const installed = inventory.agents.find(local => sameAgent(agent, local.registration));
      if (!installed) throw localFailure('NOT_FOUND', wire.commandId);
      if (installed.state === 'unavailable') throw localFailure('PROTOCOL_UNSUPPORTED', wire.commandId);
      const root = options.endpoint.instanceRoot;
      let profile = installed;
      if (loginRef !== undefined) {
        refreshExecutionConfig(root);
        const page = await ctx.company(request.target.companyId).read({ domains: ['occupancy.account', 'occupancy.accountConfig'] });
        const tx = snapshotTx(request.target, page);
        const selected = defaultLogin(root, installed);
        if (loginRef !== registerAccount(tx, selected.registration, undefined, selected.legacyLoginRef).result.accountRef) {
          const legacy = legacyLogin(root, installed);
          const saved = tx.readRow({ domain: 'occupancy.account', id: loginRef })?.value as RegisteredAccount | undefined;
          const account = saved ?? (legacy?.legacyLoginRef === loginRef ? registerAccount(tx, legacy.registration, undefined, loginRef).result : undefined);
          const known = account && sameAgent(account.registration, agent) && explicitProfile(root, account, { accountRef: loginRef }, readLegacyExecutionConfig(root));
          if (!known || !account) throw localFailure('NOT_FOUND', wire.commandId);
          profile = { ...installed, executable: known.executable, configDir: known.configDir, registration: account.registration };
        }
      }
      const launch = await officialLogin(profile, root);
      if (!launch) throw localFailure('PROTOCOL_UNSUPPORTED', wire.commandId);
      yield launch;
    },
    async *'agents.bindings'(wire, ctx) {
      const request = wire as HarnessRequest<'agents.bindings'>;
      const error = checkHarnessCaller(request, ctx.caller);
      if (error) throw localFailure(error, wire.commandId);
      if (request.params.scope && request.params.scope.companyId !== request.target.companyId) throw localFailure('INVALID_ARGUMENT', wire.commandId);
      const page = await ctx.company(request.target.companyId).read({ domains: bindingDomains });
      yield roleAgentBindings(options.endpoint.instanceRoot, request.target, page, request.params.scope, !!request.params.view);
    },
  };
}
