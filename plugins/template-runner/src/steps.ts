import type {
  ApplyStep,
  OrgNodeSnapshot,
  OrgRoleSnapshot,
  OrgSnapshot,
  Ref,
} from '@rawdesk/extensions/plugin-api';
import { TemplateValidationError, type LoadedTemplate } from './types.js';

export function templateToolError(
  location: string,
  reason: string,
  code: 'INVALID_ARGUMENT' | 'NOT_FOUND' = 'INVALID_ARGUMENT',
): Error {
  return Object.assign(new Error(reason), {
    error: {
      code,
      location,
      correlationId: location,
      retry: code === 'NOT_FOUND' ? 'none' : 'correctInput',
    },
    hint: reason,
  });
}

function activeOrgNodes(snapshot: OrgSnapshot, orgId: string): OrgNodeSnapshot[] {
  return snapshot.nodes.filter(n => !n.archived && (n.orgId === undefined || n.orgId === orgId));
}

function buildNodeById(nodes: readonly OrgNodeSnapshot[]): Map<string, OrgNodeSnapshot> {
  return new Map(nodes.map(node => [node.id, node]));
}

function nodeAncestors(
  startNodeId: string | undefined,
  nodeById: ReadonlyMap<string, OrgNodeSnapshot>,
): Array<string | undefined> {
  if (startNodeId === undefined) return [undefined];
  const chain: Array<string | undefined> = [];
  const visited = new Set<string>();
  let cursor: string | undefined = startNodeId;
  while (cursor !== undefined) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    chain.push(cursor);
    cursor = nodeById.get(cursor)?.parentId;
  }
  chain.push(undefined);
  return chain;
}

function resolveNearestBudgetScope(
  startNodeId: string | undefined,
  nodeById: ReadonlyMap<string, OrgNodeSnapshot>,
): 'world' | Ref {
  if (startNodeId === undefined) return 'world';
  const visited = new Set<string>();
  let cursorId: string | undefined = startNodeId;
  while (cursorId !== undefined) {
    if (visited.has(cursorId)) break;
    visited.add(cursorId);
    const node = nodeById.get(cursorId);
    if (!node) break;
    if (node.carriesBudget || node.carriesCredentials) {
      return { id: node.id };
    }
    cursorId = node.parentId;
  }
  return 'world';
}

function descendantLayersBFS(
  rootNodeId: string | undefined,
  nodes: readonly OrgNodeSnapshot[],
): string[] {
  const childrenByParent = new Map<string | undefined, string[]>();
  for (const node of nodes) {
    const parentKey = node.parentId;
    const list = childrenByParent.get(parentKey) ?? [];
    list.push(node.id);
    childrenByParent.set(parentKey, list);
  }
  const result: string[] = [];
  const queue: Array<string | undefined> = [rootNodeId];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift();
    for (const childId of childrenByParent.get(current) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      result.push(childId);
      queue.push(childId);
    }
  }
  return result;
}

function isInSubtree(
  candidateNodeId: string | undefined,
  rootNodeId: string | undefined,
  nodeById: ReadonlyMap<string, OrgNodeSnapshot>,
): boolean {
  if (rootNodeId === undefined) return true;
  if (candidateNodeId === undefined) return false;
  const visited = new Set<string>();
  let cursor: string | undefined = candidateNodeId;
  while (cursor !== undefined) {
    if (cursor === rootNodeId) return true;
    if (visited.has(cursor)) break;
    visited.add(cursor);
    cursor = nodeById.get(cursor)?.parentId;
  }
  return false;
}

/** Build steps to create an empty organization attributed to a template plugin. */
export function toCreateOrgSteps(loaded: LoadedTemplate, name?: string): ApplyStep[] {
  const orgName = name === undefined ? loaded.template.displayName : name.trim();
  if (!orgName) {
    throw new TemplateValidationError('input', 'name', '组织名称不能为空');
  }
  return [
    { op: 'org', key: 'org', displayName: orgName },
  ];
}

export const toApplySteps = toCreateOrgSteps;

/** Validate placement against template nodeKinds and build steps to add one node. */
export function toAddNodeSteps(
  loaded: LoadedTemplate,
  snapshot: OrgSnapshot,
  params: { orgId: string; kind: string; name: string; parentNodeId?: string },
): ApplyStep[] {
  if (snapshot.org.archived) {
    throw templateToolError('params.input.orgId', '【待产品定】组织已归档，不能继续添加层。');
  }
  const nodeName = params.name.trim();
  if (!nodeName) {
    throw templateToolError('params.input.name', '参数 name 必须是非空字符串');
  }
  const { template } = loaded;
  const kindDef = template.nodeKinds[params.kind];
  if (!kindDef) {
    const allowed = Object.keys(template.nodeKinds);
    throw templateToolError(
      'params.input.kind',
      `【待产品定】模板「${loaded.manifest.name}」中没有层种类「${params.kind}」（可用种类：${allowed.length ? allowed.join('、') : '无'}）。`,
    );
  }

  const nodes = activeOrgNodes(snapshot, params.orgId);
  const nodeById = buildNodeById(nodes);

  let parentNode: OrgNodeSnapshot | undefined;
  if (params.parentNodeId === undefined) {
    if (!kindDef.parents.includes('org')) {
      throw templateToolError(
        'params.input.parentNodeId',
        `【待产品定】层种类「${kindDef.displayName ?? params.kind}」不能直接挂在组织下，只能挂在以下层下面：${kindDef.parents.join('、')}。`,
      );
    }
  } else {
    parentNode = nodeById.get(params.parentNodeId);
    if (!parentNode) {
      throw templateToolError('params.input.parentNodeId', `【待产品定】未找到或已归档的父层节点: ${params.parentNodeId}`, 'NOT_FOUND');
    }
    if (!kindDef.parents.includes(parentNode.kind)) {
      throw templateToolError(
        'params.input.parentNodeId',
        `【待产品定】层种类「${kindDef.displayName ?? params.kind}」不能挂在「${parentNode.displayName}」（种类：${parentNode.kind}）下，允许放在：${kindDef.parents.join('、')}。`,
      );
    }
  }

  const carriesScope = kindDef.carriesBudget || kindDef.carriesCredentials;
  const executionScope: 'world' | Ref = carriesScope
    ? { key: 'node' }
    : resolveNearestBudgetScope(params.parentNodeId, nodeById);

  return [
    {
      op: 'node',
      key: 'node',
      org: { id: params.orgId },
      displayName: nodeName,
      kind: params.kind,
      carriesBudget: kindDef.carriesBudget,
      carriesCredentials: kindDef.carriesCredentials,
      ...(parentNode !== undefined && { parent: { id: parentNode.id } }),
      executionScope,
    },
  ];
}

/** Validate placement against template roleKinds and build apply steps for adding one role. */
export function toAddRoleSteps(
  loaded: LoadedTemplate,
  snapshot: OrgSnapshot,
  params: { orgId: string; kind: string; nodeId?: string; name?: string },
): { steps: ApplyStep[]; roleName: string; terminal: boolean; defaultHelperRoleId?: string } {
  if (snapshot.org.archived) {
    throw templateToolError('params.input.orgId', '【待产品定】组织已归档，不能继续添加岗位。');
  }
  const { template } = loaded;
  const roleDef = template.roleKinds.find(r => r.key === params.kind);
  if (!roleDef) {
    throw templateToolError(
      'params.input.kind',
      `【待产品定】模板「${loaded.manifest.name}」中没有岗位种类「${params.kind}」（可用种类：${template.roleKinds.map(r => r.key).join('、')}）。`,
    );
  }

  let roleName: string;
  if (params.name === undefined) {
    roleName = roleDef.displayName;
  } else {
    roleName = params.name.trim();
    if (!roleName) {
      throw templateToolError('params.input.name', '参数 name 若传入则必须是非空字符串');
    }
  }

  const nodes = activeOrgNodes(snapshot, params.orgId);
  const nodeById = buildNodeById(nodes);

  if (params.nodeId === undefined) {
    if (!roleDef.placedIn.includes('org')) {
      throw templateToolError(
        'params.input.nodeId',
        `【待产品定】岗位种类「${roleDef.displayName}（${roleDef.key}）」必须放在层里面（允许放入：${roleDef.placedIn.join('、')}），请传入 nodeId。`,
      );
    }
  } else {
    const targetNode = nodeById.get(params.nodeId);
    if (!targetNode) {
      throw templateToolError('params.input.nodeId', `【待产品定】未找到或已归档的层节点: ${params.nodeId}`, 'NOT_FOUND');
    }
    if (!roleDef.placedIn.includes(targetNode.kind)) {
      throw templateToolError(
        'params.input.nodeId',
        `【待产品定】岗位种类「${roleDef.displayName}（${roleDef.key}）」不能放在「${targetNode.displayName}」（种类：${targetNode.kind}）里，允许放入：${roleDef.placedIn.join('、')}。`,
      );
    }
  }

  const executionScope: 'world' | Ref = params.nodeId === undefined
    ? 'world'
    : resolveNearestBudgetScope(params.nodeId, nodeById);

  const activeTemplateRoles = snapshot.roles.filter(
    (r): r is OrgRoleSnapshot & { kind: string } => !r.archived && r.id !== 'raw' && r.kind !== undefined,
  );

  const ancestors = nodeAncestors(params.nodeId, nodeById);
  const hierarchyKindSet = new Set(template.hierarchyLinkKinds);
  const primaryLinkKind = template.hierarchyLinkKinds[0];

  const hasHierarchyParent = (roleId: string): boolean =>
    snapshot.relations.some(
      rel => hierarchyKindSet.has(rel.kind) && rel.to.kind === 'role' && rel.to.id === roleId,
    );

  const orgRef: Ref = { id: params.orgId };
  const linkSteps: ApplyStep[] = [];
  if (primaryLinkKind !== undefined) {
    for (const rule of template.hierarchy) {
      if (rule.to !== roleDef.key) continue;
      if (rule.from === 'raw') {
        linkSteps.push({
          op: 'link',
          org: orgRef,
          kind: primaryLinkKind,
          from: { id: 'raw' },
          to: { key: 'role' },
          ...(rule.responsibility !== undefined && { responsibility: rule.responsibility }),
        });
        continue;
      }
      for (const lvlNodeId of ancestors) {
        const superior = activeTemplateRoles.find(r => r.kind === rule.from && r.nodeId === lvlNodeId);
        if (superior) {
          linkSteps.push({
            op: 'link',
            org: orgRef,
            kind: primaryLinkKind,
            from: { id: superior.id },
            to: { key: 'role' },
            ...(rule.responsibility !== undefined && { responsibility: rule.responsibility }),
          });
          break;
        }
      }
    }

    for (const rule of template.hierarchy) {
      if (rule.from !== roleDef.key) continue;
      for (const candidate of activeTemplateRoles) {
        if (candidate.kind !== rule.to) continue;
        if (!isInSubtree(candidate.nodeId, params.nodeId, nodeById)) continue;
        if (hasHierarchyParent(candidate.id)) continue;
        linkSteps.push({
          op: 'link',
          org: orgRef,
          kind: primaryLinkKind,
          from: { key: 'role' },
          to: { id: candidate.id },
          ...(rule.responsibility !== undefined && { responsibility: rule.responsibility }),
        });
      }
    }
  }

  let defaultHelperRoleId: string | undefined;
  const helperSteps: ApplyStep[] = [];
  const helperKind = template.defaultHelperRole;
  if (helperKind !== undefined) {
    if (!roleDef.terminal && roleDef.key !== helperKind) {
      const sameLayerHelper = activeTemplateRoles.find(
        r => r.kind === helperKind && r.nodeId === params.nodeId,
      );
      let foundHelper = sameLayerHelper;
      if (!foundHelper) {
        for (const descNodeId of descendantLayersBFS(params.nodeId, nodes)) {
          const match = activeTemplateRoles.find(r => r.kind === helperKind && r.nodeId === descNodeId);
          if (match) {
            foundHelper = match;
            break;
          }
        }
      }
      if (!foundHelper) {
        for (const ancNodeId of ancestors.slice(1)) {
          const match = activeTemplateRoles.find(r => r.kind === helperKind && r.nodeId === ancNodeId);
          if (match) {
            foundHelper = match;
            break;
          }
        }
      }
      if (foundHelper) {
        defaultHelperRoleId = foundHelper.id;
      }
    } else if (roleDef.key === helperKind) {
      const ancestorSet = new Set(ancestors);
      for (const existingRole of activeTemplateRoles) {
        if (existingRole.kind === helperKind) continue;
        if (existingRole.terminal === true) continue;
        if (existingRole.defaultHelperRoleId !== undefined) continue;
        if (!ancestorSet.has(existingRole.nodeId)) continue;
        helperSteps.push({
          op: 'helper',
          role: { id: existingRole.id },
          helper: { key: 'role' },
        });
      }
    }
  }

  const roleStep: ApplyStep = {
    op: 'role',
    key: 'role',
    org: orgRef,
    displayName: roleName,
    kind: roleDef.key,
    ...(params.nodeId !== undefined && { node: { id: params.nodeId } }),
    executionScope,
    responsibility: roleDef.responsibility,
    prompt: roleDef.prompt,
    ...(roleDef.soul !== undefined && { soul: roleDef.soul }),
    ...(roleDef.permissionTags !== undefined && { permissionTags: [...roleDef.permissionTags] }),
    terminal: roleDef.terminal,
    ...(defaultHelperRoleId !== undefined && { defaultHelperRole: { id: defaultHelperRoleId } }),
  };

  return {
    steps: [roleStep, ...linkSteps, ...helperSteps],
    roleName,
    terminal: roleDef.terminal,
    ...(defaultHelperRoleId !== undefined && { defaultHelperRoleId }),
  };
}
