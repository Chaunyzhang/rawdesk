import type { OrgRelationSnapshot, OrgRoleSnapshot, OrgSnapshot } from '@rawdesk/extensions/plugin-api';
import type { LoadedTemplate, OrgChartResult, OrgChartRoleNode } from './types.js';

/** Build an organization chart tree from snapshot roles and template-declared hierarchy links. */
export function orgChart(snapshot: OrgSnapshot, loaded: LoadedTemplate): OrgChartResult {
  const hierarchyKinds = new Set(loaded.template.hierarchyLinkKinds);
  const roles = snapshot.roles.filter(role => role.id !== 'raw');
  const roleById = new Map<string, OrgRoleSnapshot>(roles.map(role => [role.id, role]));

  const childrenByParent = new Map<string, string[]>();
  const parentCount = new Map<string, number>();
  for (const role of roles) {
    childrenByParent.set(role.id, []);
    parentCount.set(role.id, 0);
  }

  const otherLinks: OrgRelationSnapshot[] = [];
  for (const rel of snapshot.relations) {
    const isHierarchyRoleEdge =
      hierarchyKinds.has(rel.kind) &&
      rel.from.kind === 'role' &&
      rel.to.kind === 'role' &&
      roleById.has(rel.from.id) &&
      roleById.has(rel.to.id);
    if (!isHierarchyRoleEdge) {
      otherLinks.push(rel);
      continue;
    }
    const list = childrenByParent.get(rel.from.id)!;
    if (!list.includes(rel.to.id)) {
      list.push(rel.to.id);
      parentCount.set(rel.to.id, (parentCount.get(rel.to.id) ?? 0) + 1);
    }
  }

  function buildNode(roleId: string, path: Set<string>): OrgChartRoleNode {
    const role = roleById.get(roleId)!;
    const nextPath = new Set(path);
    nextPath.add(roleId);
    const childIds = (childrenByParent.get(roleId) ?? []).filter(childId => !nextPath.has(childId));
    return {
      roleId: role.id,
      displayName: role.displayName,
      ...(role.kind !== undefined && { kind: role.kind }),
      ...(role.nodeId !== undefined && { nodeId: role.nodeId }),
      ...(role.responsibility !== undefined && { responsibility: role.responsibility }),
      ...(role.executionScope !== undefined && { executionScope: role.executionScope }),
      ...(role.terminal !== undefined && { terminal: role.terminal }),
      archived: role.archived === true,
      children: childIds.map(childId => buildNode(childId, nextPath)),
    };
  }

  const rootRoles = roles.filter(role => (parentCount.get(role.id) ?? 0) === 0);
  // If a runtime edit created a pure cycle with no zero-in-degree roots, emit remaining roles deterministically.
  const roots = rootRoles.length > 0 ? rootRoles : roles;

  return {
    org: snapshot.org,
    templateId: loaded.manifest.id,
    hierarchyLinkKinds: [...loaded.template.hierarchyLinkKinds],
    trees: roots.map(role => buildNode(role.id, new Set())),
    nodes: [...snapshot.nodes],
    relations: [...snapshot.relations],
    otherLinks,
  };
}
