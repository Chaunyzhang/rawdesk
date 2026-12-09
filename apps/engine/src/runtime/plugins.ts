import type { DatabaseSync } from 'node:sqlite';
import { createWorldConstraintPort, orgSnapshotFromState } from '@rawdesk/command-runtime/constraint-port';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { Receipt, WireCommandEnvelope, WorldAddress } from '@rawdesk/contracts/base';
import type { OrganizationObject, OrganizationRelation, PluginSource } from '@rawdesk/contracts/organization';
import type { createPluginHost } from '@rawdesk/extensions/host';
import type { ApplyReceipt, OrgSnapshot } from '@rawdesk/extensions/plugin-api';
import { PluginRegistryError } from '@rawdesk/extensions/registry';
import { readOrg } from '@rawdesk/organization/org';
import { organizationObject, type OrganizationReader } from '@rawdesk/organization/relations';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { pluginErrorReceipt } from './world-runtime.js';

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
}) {
  const { db, world, pluginHost } = deps;
  const pluginCallers = new WeakMap<AuthenticatedCaller, PluginSource>();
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

  function callerPlugin(caller: AuthenticatedCaller): PluginSource | undefined {
    return pluginCallers.get(caller);
  }

  function toolsCallHandler(applyHandler: WorldApplyHandler): WorldApplyHandler {
    return async (command, caller) => {
      try {
        const params = command.params as { pluginId?: string; name: string; input?: unknown };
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
          async applyOrganization({ asPlugin, requestId, steps }) {
            const taggedCaller: AuthenticatedCaller = { ...caller };
            pluginCallers.set(taggedCaller, asPlugin);
            const applyCommand: WireCommandEnvelope = {
              protocolMajor: 1,
              commandId: requestId,
              method: 'organization.apply',
              target: world,
              params: { requestId, steps },
            };
            const receipt = await applyHandler(applyCommand, taggedCaller) as Receipt & { result?: unknown };
            if ('error' in receipt) throw receipt;
            return receipt.result as ApplyReceipt;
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
        return { commandId: command.commandId, status: 'applied', commitSequence: watermark(db), result };
      } catch (reason) {
        return pluginErrorReceipt(command.commandId, reason);
      }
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
