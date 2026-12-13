import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { createWorldConstraintPort, orgSnapshotFromState } from '@rawdesk/command-runtime/constraint-port';
import { checkHarnessCaller } from '@rawdesk/command-runtime/harness-ports';
import type { OrganizationPluginCall } from '@rawdesk/command-runtime/organization-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { Receipt, WireCommandEnvelope, WorldAddress } from '@rawdesk/contracts/base';
import type { OrganizationObject, OrganizationRelation } from '@rawdesk/contracts/organization';
import type { SessionToken } from '@rawdesk/contracts/work';
import type { Diagnostics } from '@rawdesk/diagnostics/log';
import type { createPluginHost } from '@rawdesk/extensions/host';
import type { ApplyReceipt, OrgSnapshot } from '@rawdesk/extensions/plugin-api';
import { PluginRegistryError } from '@rawdesk/extensions/registry';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { readOrg } from '@rawdesk/organization/org';
import { organizationObject, type OrganizationReader } from '@rawdesk/organization/relations';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { createdRoleReadiness } from '../execution/created-role-readiness.js';
import { pluginErrorReceipt, toolCallFields } from './world-runtime.js';

const ORG_SNAPSHOT_SQL = `
  SELECT domain, id FROM current_rows
  WHERE (domain = 'organization.org' AND id = ?)
     OR (domain IN ('organization.node', 'organization.role')
         AND (value_json ->> '$.organization.orgId') = ?
         AND COALESCE(value_json ->> '$.organization.archived', 0) != 1
         AND NOT EXISTS (
           SELECT 1 FROM current_rows w
           WHERE w.domain = 'organization.worker' AND w.id = current_rows.id AND (w.value_json ->> '$.archived') = 1
         ))
     OR (domain = 'organization.relation' AND (value_json ->> '$.orgId') = ?)
`;

export function readOrgSnapshot(
  db: DatabaseSync,
  tx: Pick<OrganizationReader, 'world' | 'readRow'>,
  orgId: string,
): OrgSnapshot | undefined {
  const org = readOrg(tx, orgId);
  if (!org) return undefined;
  const rows = db.prepare(ORG_SNAPSHOT_SQL).all(orgId, orgId, orgId) as Array<{ domain: string; id: string }>;
  const objects: OrganizationObject[] = [];
  const relations: OrganizationRelation[] = [];
  for (const row of rows) {
    const current = tx.readRow({ domain: row.domain, id: row.id });
    if (!current) continue;
    if (row.domain === 'organization.relation') {
      relations.push(current.value as OrganizationRelation);
      continue;
    }
    const subjectKind = row.domain === 'organization.org' ? 'org'
      : row.domain === 'organization.node' ? 'node' : 'role';
    const obj = organizationObject(tx, { kind: subjectKind, id: row.id });
    if (obj) objects.push(obj);
  }
  return orgSnapshotFromState(org, objects, relations);
}

export type PluginHostInstance = ReturnType<typeof createPluginHost>;
export type WorldApplyHandler = (command: WireCommandEnvelope, caller: AuthenticatedCaller) => Promise<Receipt>;

export function worldPluginRuntime(deps: {
  db: DatabaseSync;
  world: WorldAddress;
  pluginHost: PluginHostInstance;
  instanceRoot?: string;
  diagnostics?: Diagnostics | undefined;
}) {
  const { db, world, pluginHost, diagnostics } = deps;
  const pluginCallers = new WeakMap<AuthenticatedCaller, OrganizationPluginCall>();
  const dbReader: Pick<OrganizationReader, 'world' | 'readRow'> = {
    world,
    readRow(ref) {
      const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id) as
        { version: number; value_json: string } | undefined;
      return row ? { version: row.version, value: JSON.parse(row.value_json) } : undefined;
    },
  };

  const constraints = createWorldConstraintPort(
    (tx, orgId) => readOrgSnapshot(db, tx, orgId),
    pluginHost.constraintPort().check,
  );

  function callerPlugin(caller: AuthenticatedCaller): OrganizationPluginCall | undefined {
    return pluginCallers.get(caller);
  }

  function activeAttemptId(session: SessionToken) {
    try {
      const { current, attempt } = occupancyOf(dbReader, session.role);
      if (!attempt || attempt.terminalSourceId || !['starting', 'inRound', 'waitingOwner'].includes(attempt.state)) return;
      const round = attempt.binding.round;
      if (current?.attemptId === round.attemptId && current.sessionId === session.sessionId &&
          current.occupancyGeneration === session.occupancyGeneration && round.sessionId === session.sessionId &&
          round.occupancyGeneration === session.occupancyGeneration && isDeepStrictEqual(round.role, session.role) &&
          isDeepStrictEqual(attempt.tree, session.tree)) return round.attemptId;
    } catch (reason) {
      diagnostics?.fault(reason, { method: 'tools.call', segment: 'tool.attempt' });
    }
  }

  function toolsCallHandler(applyHandler: WorldApplyHandler): WorldApplyHandler {
    return async (command, caller) => {
      const start = performance.now();
      const session = (caller as AuthenticatedCaller & { session?: SessionToken }).session;
      const attemptId = session && diagnostics ? activeAttemptId(session) : undefined;
      let receipt: Receipt;
      try {
        const params = command.params as { pluginId?: string; name: string; input?: unknown };
        const createdRoles = new Set<string>();
        const result = await pluginHost.callTool(params, {
          principal: caller.principal === 'role' ? 'role' : 'owner',
          subjectId: caller.subjectId,
          commandId: command.commandId,
          callerKey: JSON.stringify([
            caller.source.deviceId,
            caller.principal,
            caller.subjectId,
            caller.sourceGeneration,
          ]),
          async applyOrganization({ asPlugin, requestId, steps, inheritCreatorAgentFor }) {
            const taggedCaller: AuthenticatedCaller = { ...caller };
            pluginCallers.set(taggedCaller, { ...asPlugin, ...(inheritCreatorAgentFor && { inheritCreatorAgentFor }) });
            const applyCommand: WireCommandEnvelope = {
              protocolMajor: 1,
              commandId: requestId,
              method: 'organization.apply',
              target: world,
              params: { requestId, steps },
            };
            const receipt = await applyHandler(applyCommand, taggedCaller) as Receipt & { result?: unknown };
            if ('error' in receipt) throw receipt;
            const applied = receipt.result as ApplyReceipt;
            for (const step of steps) if (step.op === 'role') {
              const id = applied.keys[step.key];
              if (id) createdRoles.add(id);
            }
            return applied;
          },
          async readOrganization(orgId) {
            const snapshot = readOrgSnapshot(db, dbReader, orgId);
            if (!snapshot) {
              throw new PluginRegistryError('NOT_FOUND', 'orgId', `Organization not found: ${orgId}`,
                `【待产品定】未找到组织 ${orgId}。`);
            }
            return snapshot;
          },
        });
        // Only enrich a seat this call actually created. Keep the read on the
        // host side of the plugin boundary and tolerate a post-commit read failure.
        const commitSequence = watermark(db);
        const roleId = result.output.roleId;
        let output = result.output;
        if (deps.instanceRoot && typeof roleId === 'string' && createdRoles.has(roleId) &&
            !checkHarnessCaller({ protocolMajor: 1, commandId: command.commandId, method: 'agents.bindings',
              target: world, params: { view: 'agents' } }, caller)) {
          try {
            const readiness = createdRoleReadiness({ ...dbReader, commitSequence, findReceipt: () => undefined },
              { ...world, roleId }, deps.instanceRoot);
            output = { ...output, readiness };
          } catch (reason) {
            diagnostics?.fault(reason, { method: 'tools.call', segment: 'tool.readiness' });
            output = { ...output, readiness: { ready: null, reasonCode: 'unverified',
              reason: '岗位已创建，就绪状态暂不可查。请核对 agents_bindings 和 agents_list，勿重复建岗或派单。' } };
          }
        }
        receipt = { commandId: command.commandId, status: 'applied', commitSequence, result: { ...result, output } };
      } catch (reason) {
        receipt = pluginErrorReceipt(command.commandId, reason);
      }
      if (caller.principal === 'role') diagnostics?.op({ method: command.method, commandId: command.commandId,
        kind: 'command', result: 'error' in receipt ? receipt.error.code : receipt.status, durationMs: performance.now() - start,
        roleId: session?.role.roleId, attemptId, ...toolCallFields(pluginHost, command, receipt) });
      return receipt;
    };
  }

  const pluginToolSource = {
    list: () => pluginHost.listTools(),
    findByMcpName: (mcpName: string) => pluginHost.findToolByMcpName(mcpName),
  };

  return {
    constraints,
    callerPlugin,
    toolsCallHandler,
    pluginToolSource,
  };
}
