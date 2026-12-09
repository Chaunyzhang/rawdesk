import type { ConstraintAnswer, ConstraintQuery, OrgSnapshot } from '@rawdesk/extensions/plugin-api';
import type { LoadedTemplate } from './types.js';

export const DEFAULT_CONSTRAINT_REASON = '【待产品定】该组织模板不允许当前方向的操作。';

type HierarchyGraph = {
  roleIds: Set<string>;
  children: Map<string, Set<string>>;
  parents: Map<string, Set<string>>;
  depths: Map<string, number>;
  hasCycle: boolean;
};

function buildHierarchyGraph(snapshot: OrgSnapshot, hierarchyLinkKinds: readonly string[]): HierarchyGraph {
  const roleIds = new Set(snapshot.roles.filter(role => role.id !== 'raw').map(role => role.id));
  const hierarchyKinds = new Set(hierarchyLinkKinds);
  const children = new Map<string, Set<string>>();
  const parents = new Map<string, Set<string>>();

  for (const id of roleIds) {
    children.set(id, new Set());
    parents.set(id, new Set());
  }

  for (const rel of snapshot.relations) {
    if (!hierarchyKinds.has(rel.kind)) continue;
    if (rel.from.kind !== 'role' || rel.to.kind !== 'role') continue;
    if (!roleIds.has(rel.from.id) || !roleIds.has(rel.to.id)) continue;
    children.get(rel.from.id)!.add(rel.to.id);
    parents.get(rel.to.id)!.add(rel.from.id);
  }

  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  let hasCycle = false;

  function depthOf(id: string): number {
    const cached = depths.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) {
      hasCycle = true;
      return 0;
    }
    visiting.add(id);
    let maxParentDepth = -1;
    for (const parent of parents.get(id) ?? []) {
      const parentDepth = depthOf(parent);
      if (parentDepth > maxParentDepth) maxParentDepth = parentDepth;
    }
    visiting.delete(id);
    const computed = maxParentDepth + 1;
    depths.set(id, computed);
    return computed;
  }

  for (const id of roleIds) {
    depthOf(id);
  }

  return { roleIds, children, parents, depths, hasCycle };
}

function isStrictAncestor(graph: HierarchyGraph, ancestorId: string, descendantId: string): boolean {
  if (ancestorId === descendantId) return false;
  const visited = new Set<string>();
  const queue = [...(graph.children.get(ancestorId) ?? [])];
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (next === descendantId) return true;
    if (visited.has(next)) continue;
    visited.add(next);
    for (const child of graph.children.get(next) ?? []) {
      if (!visited.has(child)) queue.push(child);
    }
  }
  return false;
}

function isAdjacent(graph: HierarchyGraph, a: string, b: string): boolean {
  return (
    graph.children.get(a)?.has(b) === true ||
    graph.children.get(b)?.has(a) === true
  );
}

/** Evaluate declarative template constraints against a read-only organization snapshot. */
export function checkConstraints(
  loaded: LoadedTemplate,
  query: ConstraintQuery,
  snapshot: OrgSnapshot,
): ConstraintAnswer {
  const matching = loaded.template.constraints.filter(rule => rule.ops.includes(query.op));
  if (matching.length === 0) return { allow: true };

  const graph = buildHierarchyGraph(snapshot, loaded.template.hierarchyLinkKinds);

  for (const rule of matching) {
    const reason = rule.reason ?? DEFAULT_CONSTRAINT_REASON;
    if (rule.direction === 'any') continue;
    if (rule.allowRaw && query.callerRoleId === 'raw') continue;

    if (rule.direction === 'none') {
      return { allow: false, reason };
    }

    const targets = rule.allowRaw
      ? query.targetIds.filter(id => id !== 'raw')
      : query.targetIds;
    if (targets.length === 0) continue;

    if (!graph.roleIds.has(query.callerRoleId)) {
      return { allow: false, reason };
    }

    for (const targetId of targets) {
      if (!graph.roleIds.has(targetId)) {
        return { allow: false, reason };
      }
      if (graph.hasCycle) {
        return { allow: false, reason };
      }
      let ok = false;
      switch (rule.direction) {
        case 'down':
          ok = isStrictAncestor(graph, query.callerRoleId, targetId);
          break;
        case 'up':
          ok = isStrictAncestor(graph, targetId, query.callerRoleId);
          break;
        case 'adjacent':
          ok = isAdjacent(graph, query.callerRoleId, targetId);
          break;
        case 'sameLevel':
          ok = graph.depths.get(query.callerRoleId) === graph.depths.get(targetId);
          break;
      }
      if (!ok) {
        return { allow: false, reason };
      }
    }
  }

  return { allow: true };
}
