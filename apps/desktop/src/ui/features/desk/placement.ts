import type { CreatedOrganization } from '@rawdesk/contracts/base';
import { nodeOf } from './scope.js';

export function rolePlacements(company: CreatedOrganization | undefined) {
  const structure = company?.structure;
  const objects = structure?.objects ?? [];
  const orgs = new Map(structure?.orgs?.map((org) => [org.id, org]));
  const nodes = new Map(objects.filter((obj) => obj.subject.kind === 'node').map((node) => [node.subject.id, node]));
  const roleObjById = new Map(objects.filter((obj) => obj.subject.kind === 'role').map((role) => [role.subject.id, role]));
  const roleNodeOf = new Map<string, string | undefined>();
  const roleGroupOf = new Map<string, string | undefined>();
  const invalid = new Map<string, string>();
  const checked = new Map<string, string | undefined>();

  function orgProblem(orgId: string | undefined) {
    if (!orgId) return;
    const org = orgs.get(orgId);
    return !org ? 'ORG_MISSING' : org.archived ? 'ORG_ARCHIVED' : undefined;
  }

  function nodeProblem(nodeId: string) {
    const path = new Set<string>();
    let current: string | undefined = nodeId;
    let problem: string | undefined;
    while (current) {
      if (checked.has(current)) { problem = checked.get(current); break; }
      if (path.has(current)) { problem = 'NODE_CYCLE'; break; }
      path.add(current);
      const node = nodes.get(current);
      if (!node || node.archived) { problem = node ? 'NODE_ARCHIVED' : 'NODE_MISSING'; break; }
      problem = orgProblem(node.orgId);
      if (problem) break;
      current = node.parentId;
      if (current && nodes.has(current) && nodes.get(current)?.orgId !== node.orgId) { problem = 'ORG_MISMATCH'; break; }
    }
    for (const id of path) checked.set(id, problem);
    return problem;
  }

  for (const { address: { roleId } } of company?.roles ?? []) {
    const role = roleObjById.get(roleId);
    if (role?.archived) continue;
    const nodeId = role?.nodeId ?? nodeOf(role?.values.executionScope);
    const node = nodeId ? nodes.get(nodeId) : undefined;
    const problem = (structure && !role ? 'ROLE_MISSING' : undefined) ?? orgProblem(role?.orgId)
      ?? (nodeId ? nodeProblem(nodeId) : undefined)
      ?? (role?.orgId && node && node.orgId !== role.orgId ? 'ORG_MISMATCH' : undefined);
    if (problem) {
      invalid.set(roleId, problem);
      continue;
    }
    roleNodeOf.set(roleId, nodeId);
    roleGroupOf.set(roleId, role?.orgId ?? node?.orgId ?? nodeId);
  }
  return { roleObjById, roleNodeOf, roleGroupOf, invalid };
}
