import type { ApplyStep, Ref } from '@rawdesk/extensions/plugin-api';
import { TemplateValidationError, type LoadedTemplate, type TemplateEndpoint, type TemplateNodeDef, type TemplateRoleDef } from './types.js';

function endpointRef(endpoint: TemplateEndpoint): Ref {
  if (endpoint.kind === 'role' && endpoint.key === 'raw') {
    return { id: 'raw' };
  }
  return { key: `${endpoint.kind}:${endpoint.key}` };
}

function orderNodes(nodes: readonly TemplateNodeDef[]): TemplateNodeDef[] {
  const byKey = new Map(nodes.map(node => [node.key, node]));
  const ordered: TemplateNodeDef[] = [];
  const visited = new Set<string>();

  function visit(node: TemplateNodeDef) {
    if (visited.has(node.key)) return;
    if (node.executionScope !== 'world' && node.executionScope !== node.key) {
      const parent = byKey.get(node.executionScope);
      if (parent) visit(parent);
    }
    visited.add(node.key);
    ordered.push(node);
  }

  for (const node of nodes) visit(node);
  return ordered;
}

function effectiveHelperKey(role: TemplateRoleDef, templateDefaultHelper?: string): string | undefined {
  if (role.defaultHelperRole === 'none') return undefined;
  if (role.defaultHelperRole !== undefined) return role.defaultHelperRole;
  if (templateDefaultHelper !== undefined && !role.terminal && role.key !== templateDefaultHelper) {
    return templateDefaultHelper;
  }
  return undefined;
}

function orderRoles(roles: readonly TemplateRoleDef[], templateDefaultHelper?: string): TemplateRoleDef[] {
  const byKey = new Map(roles.map(role => [role.key, role]));
  const ordered: TemplateRoleDef[] = [];
  const state = new Map<string, 1 | 2>();

  function visit(role: TemplateRoleDef) {
    const current = state.get(role.key);
    if (current === 2) return;
    if (current === 1) return; // Self/mutual helper cycle fallback: keep deterministic order.
    state.set(role.key, 1);
    const helperKey = effectiveHelperKey(role, templateDefaultHelper);
    if (helperKey && helperKey !== role.key) {
      const helper = byKey.get(helperKey);
      if (helper) visit(helper);
    }
    state.set(role.key, 2);
    ordered.push(role);
  }

  for (const role of roles) visit(role);
  return ordered;
}

/** Convert a loaded template and organization name into atomic organization.apply steps. */
export function toApplySteps(loaded: LoadedTemplate, name?: string): ApplyStep[] {
  const { template } = loaded;
  const orgName = name === undefined ? template.displayName : name.trim();
  if (!orgName) {
    throw new TemplateValidationError('input', 'name', '组织名称不能为空');
  }

  const orgRef: Ref = { key: 'org' };
  const steps: ApplyStep[] = [
    { op: 'org', key: 'org', displayName: orgName },
  ];

  for (const node of orderNodes(template.nodes)) {
    const kindDef = template.nodeKinds[node.kind]!;
    steps.push({
      op: 'node',
      key: `node:${node.key}`,
      org: orgRef,
      displayName: node.displayName,
      kind: node.kind,
      carriesBudget: kindDef.carriesBudget,
      carriesCredentials: kindDef.carriesCredentials,
      ...(node.responsibility !== undefined && { responsibility: node.responsibility }),
      ...(node.rules !== undefined && { rules: node.rules }),
      executionScope: node.executionScope === 'world' ? 'world' : { key: `node:${node.executionScope}` },
    });
  }

  for (const role of orderRoles(template.roles, template.defaultHelperRole)) {
    const helperKey = effectiveHelperKey(role, template.defaultHelperRole);
    steps.push({
      op: 'role',
      key: `role:${role.key}`,
      org: orgRef,
      displayName: role.displayName,
      executionScope: role.executionScope === 'world' ? 'world' : { key: `node:${role.executionScope}` },
      responsibility: role.responsibility,
      prompt: role.prompt,
      ...(role.soul !== undefined && { soul: role.soul }),
      ...(role.permissionTags !== undefined && { permissionTags: [...role.permissionTags] }),
      terminal: role.terminal,
      ...(helperKey !== undefined && { defaultHelperRole: { key: `role:${helperKey}` } }),
    });
  }

  for (const relation of template.relations) {
    steps.push({
      op: 'link',
      org: orgRef,
      kind: relation.kind,
      from: endpointRef(relation.from),
      to: endpointRef(relation.to),
      ...(relation.responsibility !== undefined && { responsibility: relation.responsibility }),
    });
  }

  return steps;
}
