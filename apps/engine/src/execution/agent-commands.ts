import { isDeepStrictEqual } from 'node:util';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkHarnessCaller, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import { workScope } from '@rawdesk/command-runtime/assignment-commands';
import type { AuthenticatedCaller, TransactionPort, TransactionReader } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite } from '@rawdesk/command-runtime/session-caller';
import { readExecutionScope, type CompanyAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { AgentBindings, AgentScanTime, LocalAgentList, RegisteredAccount } from '@rawdesk/contracts/harness';
import { localFailure } from '@rawdesk/device-transport/local';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { organizationObject } from '@rawdesk/organization/relations';
import type { CompanySnapshot } from '@rawdesk/sqlite-store/read-worker';
import type { EngineAssembly } from '../server.js';
import type { Start } from '../runtime/writer-config.js';
import type { Commit } from '../runtime/writer-commands.js';
import { readLegacyExecutionConfig } from './account-config.js';
import { roleAgent } from './role-agent.js';
import { broker, BrokerNotConnected } from './broker.js';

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
  'organization.inheritedLegacyAgent', 'occupancy.accountBinding', 'occupancy.account', 'occupancy.accountConfig'];

export function roleAgentBindings(root: string, company: CompanyAddress, page: CompanySnapshot,
  requestedScope?: HarnessRequest<'agents.bindings'>['params']['scope']): AgentBindings {
  const byKey = new Map(page.rows.map(({ ref, row }) => [JSON.stringify([ref.domain, ref.id]), row]));
  const tx: TransactionReader = { company, commitSequence: page.watermark, findReceipt: () => undefined,
    readRow: ref => byKey.get(JSON.stringify([ref.domain, ref.id])) };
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
    if (!requestedScope && effective.source === 'missing' && !('inherited' in effective)) {
      const home = workScope(tx, {}, role);
      if (!isDeepStrictEqual(scope, home)) effective = roleAgent(tx, role, home, legacy);
    }
    const binding = 'binding' in effective ? effective.binding : undefined;
    const selection = binding?.selection ?? (effective.source === 'legacy' ? effective.selection : undefined);
    roles.push({ role, scope: effective.selectionScope, displayName: info.values.displayName ?? '未命名岗位', source: effective.source,
      ...(selection && { selection }), bindingVersion: binding?.version ?? 0,
      occupancyGeneration: current?.sessionId ? Number(current.occupancyGeneration) : 0 });
  }
  return { roles };
}

export function agentReaders(options: Start): NonNullable<EngineAssembly['readers']> {
  return {
    async *'agents.list'(wire, ctx) {
      const request = wire as HarnessRequest<'agents.list'>;
      const error = checkHarnessCaller(request, ctx.caller);
      if (error) throw localFailure(error, wire.commandId);
      const company = ctx.company(request.target.companyId);
      const [inventory, page] = await Promise.all([
        broker<Omit<LocalAgentList, 'registered'>>(options, { localAgents: 'list' }, ctx.signal),
        company.read({ domains: ['occupancy.account'] }),
      ]);
      yield { ...inventory, registered: page.rows.map(({ row }) => row.value as RegisteredAccount) } satisfies LocalAgentList;
    },
    async *'agents.bindings'(wire, ctx) {
      const request = wire as HarnessRequest<'agents.bindings'>;
      const error = checkHarnessCaller(request, ctx.caller);
      if (error) throw localFailure(error, wire.commandId);
      if (request.params.scope && request.params.scope.companyId !== request.target.companyId) throw localFailure('INVALID_ARGUMENT', wire.commandId);
      const page = await ctx.company(request.target.companyId).read({ domains: bindingDomains });
      yield roleAgentBindings(options.endpoint.instanceRoot, request.target, page, request.params.scope);
    },
  };
}
