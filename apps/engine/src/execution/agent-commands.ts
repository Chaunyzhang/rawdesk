import { accountSettings } from './account-settings.js';
import { BroadcastChannel } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { releaseDispatchRetries } from './dispatch-retry.js';
import { discoveryObservation, observeDiscoveredLogin } from './account-recovery.js';
import { isDeepStrictEqual } from 'node:util';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkHarnessCaller, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { AuthenticatedCaller, TransactionPort, TransactionReader } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite } from '@rawdesk/command-runtime/session-caller';
import { readExecutionScope, type WorldAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { localAgentNames, officialLogin, type AccountBinding, type AgentBindings, type AgentLoginFlow, type AgentLoginStatus, type AgentRef, type AgentScanTime, type AgentStatus,
  type LocalAgent, type LocalAgentList, type RegisteredAccount } from '@rawdesk/contracts/harness';
import { localFailure } from '@rawdesk/device-transport/local';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { readRegisteredAccount, registerAccount, sameAgent, seatExecutionScope } from '@rawdesk/occupancy/accounts';
import { readAccountStatus } from '@rawdesk/occupancy/account-status';
import { organizationObject } from '@rawdesk/organization/relations';
import type { WorldSnapshot } from '@rawdesk/sqlite-store/read-worker';
import type { EngineAssembly } from '../server.js';
import type { ReadContext } from '../runtime/world-runtime.js';
import type { Start } from '../runtime/writer-config.js';
import type { Commit } from '../runtime/writer-commands.js';
import { installedAgent, refreshExecutionConfig, defaultLogin, verifyLocalLogin, watchRoundProfiles } from './account-config.js';
import { roleAgent } from './role-agent.js';
import { agentModelTables } from './agent-models.js';
import { nextMailSelection } from './wake.js';
import { broker, BrokerNotConnected } from './broker.js';
import { fault } from '@rawdesk/diagnostics/log';

export function worldAgentProfiles(options: Start, db: DatabaseSync, commit: Commit,
  active: () => boolean, changed: () => void) {
  const root = options.endpoint.instanceRoot;
  const bindings = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.accountBinding' ORDER BY id");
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
          const info = organizationObject(tx, { kind: 'role', id: binding.role.roleId });
          if (!info || info.archived) continue;
          const seatScope = seatExecutionScope(tx, binding.role);
          if (!isDeepStrictEqual(readExecutionScope(tx.world.worldId, binding.scope), seatScope)) continue;
          const appointed = roleAgent(tx, binding.role, seatScope);
          if (appointed.source === 'explicit') placements.set(appointed.account.accountRef, binding);
          roles.set(binding.role.roleId, binding.role);
        }
        // An appointment can serve mail outside its home business. Use the same
        // role and work scope as prepareRound when attributing that login's notice.
        for (const role of roles.values()) {
          const mail = nextMailSelection(db, tx, role);
          if (!mail) continue;
          const scope = seatExecutionScope(tx, role);
          const agent = roleAgent(tx, role, scope, true);
          if (agent.source === 'explicit') placements.set(agent.account.accountRef, { role, scope });
        }
        for (const { id } of accounts.all()) {
          const login = readRegisteredAccount(tx, String(id));
          if (!login || login.suspectedIdentitySourceRef) continue;
          const binding = placements.get(String(id));
          observeDiscoveredLogin(tx, root, login.account, binding?.role,
            binding && readExecutionScope(tx.world.worldId, binding.scope));
        }
        releaseDispatchRetries(db, tx, Date.now(), root);
      });
      return configChanged || watermark(db) !== before;
    } catch (error) {
      if ((error as { code?: string })?.code !== 'WRITE_CONFLICT') fault(error, { segment: 'agent-login-refresh', category: 'login' });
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
      return tx.findReceipt({ worldId: tx.world.worldId, sourceDeviceId: caller.source.deviceId,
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

const bindingDomains = ['organization.role', 'organization.worker', 'organization.world', 'occupancy.current',
  'organization.inheritedAgent', 'occupancy.agentBinding', 'occupancy.agentLoginRoute', 'occupancy.accountBinding', 'occupancy.account', 'occupancy.accountConfig'];

function snapshotTx(world: WorldAddress, page: WorldSnapshot): TransactionReader {
  const byKey = new Map(page.rows.map(({ ref, row }) => [JSON.stringify([ref.domain, ref.id]), row]));
  return { world, commitSequence: page.watermark, findReceipt: () => undefined,
    readRow: ref => byKey.get(JSON.stringify([ref.domain, ref.id])) };
}

function defaultFullAccessMode(driverId: string): string | undefined {
  if (driverId === 'claude') return 'bypassPermissions';
  if (driverId === 'codex' || driverId === 'agy') return 'full-access';
  return undefined;
}

function displayedAgent({ agent, model, reasoningEffort, permissionMode }: ReturnType<typeof roleAgent>) {
  if (!agent) return {};
  const mode = permissionMode ?? defaultFullAccessMode(agent.driverId);
  return { agent, ...(model !== undefined && { model }), ...(reasoningEffort !== undefined && { reasoningEffort }),
    ...(mode !== undefined && { permissionMode: mode }) };
}

export function roleAgentBindings(_root: string, world: WorldAddress, page: WorldSnapshot,
  requestedScope?: HarnessRequest<'agents.bindings'>['params']['scope'], agentView = false, modelBindings = false): AgentBindings {
  const tx = snapshotTx(world, page);
  const roles: AgentBindings['roles'] = [];
  const scope = requestedScope && readExecutionScope(world.worldId, requestedScope);
  for (const { ref } of page.rows) {
    if (ref.domain !== 'organization.role') continue;
    const role = { ...world, roleId: ref.id };
    const info = organizationObject(tx, { kind: 'role', id: ref.id });
    if (!info || info.archived) continue;
    const { current } = occupancyOf(tx, role, false);
    const configured = roleAgent(tx, role, scope);
    // A role's organizational parent can differ from its execution scope. Keep the exact
    // scope/version pair intact, even if there is an old binding outside the current seat.
    const home = modelBindings && scope && seatExecutionScope(tx, role);
    const effective = home && !isDeepStrictEqual(home, configured.selectionScope) && roleAgent(tx, role, home);
    roles.push({ ...(agentView && displayedAgent(configured)), role, scope: configured.selectionScope,
      displayName: info.values.displayName ?? '未命名岗位', source: configured.source,
      ...(!agentView && configured.selection && { selection: configured.selection }), bindingVersion: configured.version,
      ...(modelBindings && configured.provenance && { provenance: configured.provenance }),
      ...(effective && { effective: { scope: effective.selectionScope, source: effective.source, bindingVersion: effective.version,
        ...(effective.provenance && { provenance: effective.provenance }), ...displayedAgent(effective) } }),
      occupancyGeneration: current?.sessionId ? Number(current.occupancyGeneration) : 0 });
  }
  return { roles };
}

type LoginDetails = Record<string, Pick<AgentLoginStatus, 'email' | 'resetsAt' | 'resetCredits'>>;

function catalog(root: string, tx: TransactionReader, agents: LocalAgent[], registered: RegisteredAccount[], bindings: AccountBinding[],
  alternateAgents: LocalAgent[] = [], details?: LoginDetails): AgentStatus[] {
  const { deviceId, instanceId } = tx.world;
  const modelTable = agentModelTables(root);
  return Object.entries(localAgentNames).map(([driverId, name]) => {
    const agent: AgentRef = { driverId, execution: { deviceId, instanceId } };
    const installed = agents.find(a => sameAgent(a.registration, agent));
    const accounts = registered.filter(login => sameAgent(login.registration, agent));
    const selected = installed && defaultLogin(installed);
    const primary = selected && registerAccount(tx, selected.registration).result;
    if (primary && !accounts.some(a => a.accountRef === primary.accountRef)) accounts.unshift(primary);
    const state: AgentStatus['state'] = installed?.state ?? 'unavailable';
    const logins = accounts.map(account => {
      const { accountRef: loginRef, registration: { authMode } } = account;
      const scanned = primary?.accountRef === loginRef ? installed : alternateAgents.find(candidate =>
        sameAgent(candidate.registration, agent) && candidate.registration.authMode === authMode && candidate.registration.configRef === account.registration.configRef);
      const status = scanned ? discoveryObservation(loginRef, scanned) : readAccountStatus(tx, loginRef);
      const authenticated = scanned ? scanned.authenticated : tx.readRow({ domain: 'occupancy.accountStatus', id: loginRef })?.value.authenticated;
      const placements = bindings.filter(b => b.selection.accountRef === loginRef).map(({ role, scope }) => ({ role, scope }));
      return { loginRef, authMode, state: status, ...(scanned && details?.[account.registration.configRef]), ...(placements.length && { placements }), ...(typeof authenticated === 'boolean' && { authenticated }) };
    });
    const login = primary && logins.find(l => l.loginRef === primary.accountRef);
    return { agent, name, installed: !!installed, state, logins, models: modelTable(installed), ...(primary && { defaultLoginRef: primary.accountRef }), ...(installed?.version && { version: installed.version }),
      ...(login?.authenticated !== undefined && { authenticated: login.authenticated }),
      ...(!installed ? { reason: '这台设备上没找到这个 Agent。' } : installed.state === state && installed.reason ? { reason: installed.reason } : {}) };
  });
}

async function localInventory(options: Start, signal: AbortSignal, detailed: boolean) {
  type Inventory = Omit<LocalAgentList, 'registered'> & { alternateAgents?: LocalAgent[]; details?: LoginDetails };
  return broker<Inventory>(options, { localAgents: detailed ? 'status' : 'list' }, signal);
}

export function agentReaders(options: Start): NonNullable<EngineAssembly['readers']> {
  return {
    async *'agents.accountSettings'(wire, ctx) {
      const request = wire as HarnessRequest<'agents.accountSettings'>;
      const denied = checkHarnessCaller(request, ctx.caller);
      if (denied) throw localFailure(denied, wire.commandId);
      const page = await ctx.world(request.target.worldId).read({ domains: ['occupancy.account', 'occupancy.accountConfig'] });
      const settings = await accountSettings(options, snapshotTx(request.target, page));
      if (settings.accounts.some(account => account.configRef)) {
        const inventory = await localInventory(options, ctx.signal, true).catch(() => undefined);
        for (const account of settings.accounts) {
          const email = account.configRef && inventory?.details?.[account.configRef]?.email;
          if (email) account.email = email;
        }
      }
      yield settings;
    },
    async *'agents.list'(wire, ctx) {
      const request = wire as HarnessRequest<'agents.list'>;
      const error = checkHarnessCaller(request, ctx.caller);
      if (error) throw localFailure(error, wire.commandId);
      const world = ctx.world(request.target.worldId);
      const [inventory, page] = await Promise.all([
        localInventory(options, ctx.signal, !!request.params.view),
        world.read({ domains: request.params.view ? ['organization.role', 'organization.worker', 'occupancy.current', 'occupancy.account', 'occupancy.accountConfig', 'occupancy.accountStatus', 'occupancy.accountBinding', 'occupancy.agentBinding', 'occupancy.agentLoginRoute'] : ['occupancy.account'] }),
      ]);
      if (request.params.view && inventory.agents.some(a => a.observation &&
          installedAgent(options.endpoint.instanceRoot, a.registration)?.observation?.sourceRef !== a.observation.sourceRef))
        refreshExecutionConfig(options.endpoint.instanceRoot);
      const registered = page.rows.filter(r => r.ref.domain === 'occupancy.account').map(({ row }) => row.value as RegisteredAccount);
      const agents = inventory.agents.map(({ observation, ...prior }) => prior);
      let catalogView: AgentStatus[] | undefined;
      if (request.params.view) {
        const tx = snapshotTx(request.target, page);
        const bindings = page.rows.flatMap(({ ref, row }) => {
          if (ref.domain !== 'occupancy.accountBinding') return [];
          const { role, scope } = row.value as AccountBinding;
          const info = organizationObject(tx, { kind: 'role', id: role.roleId });
          if (!info || info.archived) return [];
          const seatScope = seatExecutionScope(tx, role);
          if (!isDeepStrictEqual(readExecutionScope(tx.world.worldId, scope), seatScope)) return [];
          const appointment = roleAgent(tx, role, seatScope);
          return (appointment.source === 'explicit' || appointment.source === 'suspectedIdentityChange') && appointment.binding ? [appointment.binding] : [];
        });
        catalogView = catalog(options.endpoint.instanceRoot, tx, inventory.agents, registered, bindings, inventory.alternateAgents,
          ctx.caller.principal === 'owner' ? inventory.details : undefined);
      }
      yield { scannedAtMs: inventory.scannedAtMs, agents, registered, ...(catalogView && { catalog: catalogView }) } satisfies LocalAgentList;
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
        const page = await ctx.world(request.target.worldId).read({ domains: ['occupancy.account', 'occupancy.accountConfig'] });
        const resolved = verifyLocalLogin(root, snapshotTx(request.target, page), agent, loginRef, installed);
        if (!resolved) throw localFailure('NOT_FOUND', wire.commandId);
        if (resolved.profile) {
          profile = { ...installed, executable: resolved.profile.executable, configDir: resolved.profile.configDir, registration: resolved.registration };
        }
      }
      const { flowId, deviceCode } = request.params;
      if (agent.driverId === 'codex' || agent.driverId === 'claude') {
        if (profile.registration.authMode !== 'subscription' || deviceCode && agent.driverId !== 'codex')
          throw localFailure('INVALID_ARGUMENT', wire.commandId);
        yield await broker<AgentLoginFlow>(options, { localAgents: { login: profile.registration, flowId, deviceCode } }, ctx.signal);
        return;
      }
      if (flowId || deviceCode) throw localFailure('INVALID_ARGUMENT', wire.commandId);
      const launch = await officialLogin(profile, root);
      if (!launch) throw localFailure('PROTOCOL_UNSUPPORTED', wire.commandId);
      yield launch;
    },
    async *'agents.bindings'(wire, ctx: ReadContext & { modelBindings?: boolean }) {
      const request = wire as HarnessRequest<'agents.bindings'>;
      const error = checkHarnessCaller(request, ctx.caller);
      if (error) throw localFailure(error, wire.commandId);
      if (request.params.scope && request.params.scope.worldId !== request.target.worldId) throw localFailure('INVALID_ARGUMENT', wire.commandId);
      const page = await ctx.world(request.target.worldId).read({ domains: bindingDomains });
      yield roleAgentBindings(options.endpoint.instanceRoot, request.target, page, request.params.scope, !!request.params.view, ctx.modelBindings);
    },
  };
}
