import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function parseTemplate(dir) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(join(dir, 'template.json'), 'utf8'));
  } catch (error) {
    throw Object.assign(new Error('Invalid template.json'), {
      file: 'template.json',
      location: 'root',
      reason: String(error),
    });
  }
  if (typeof raw?.invalidLoc === 'string') {
    throw Object.assign(new Error(raw.invalidReason || 'Invalid template'), {
      file: 'template.json',
      location: raw.invalidLoc,
      reason: raw.invalidReason || 'Invalid template field',
    });
  }
  return raw;
}

function ancestors(relations, hierarchyKinds, rootId) {
  const parents = new Map();
  for (const rel of relations) {
    if (!hierarchyKinds.includes(rel.kind)) continue;
    const set = parents.get(rel.to.id) ?? new Set();
    set.add(rel.from.id);
    parents.set(rel.to.id, set);
  }
  const seen = new Set();
  const stack = [rootId];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const parent of parents.get(cur) ?? []) {
      if (!seen.has(parent)) {
        seen.add(parent);
        stack.push(parent);
      }
    }
  }
  return seen;
}

export default (() => {
  const templates = new Map();
  return {
    setDependents(plugins) {
      templates.clear();
      for (const plugin of plugins) {
        templates.set(plugin.manifest.id, { plugin, tpl: parseTemplate(plugin.dir) });
      }
    },
    tools() {
      return [
        {
          name: 'mini.list',
          description: 'List test fixture templates',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        },
        {
          name: 'mini.createOrg',
          description: 'Create org from fixture template',
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              templateId: { type: 'string', minLength: 1 },
              name: { type: 'string', minLength: 1 },
            },
            required: ['templateId', 'name'],
          },
        },
      ];
    },
    async callTool(name, input, host) {
      if (name === 'mini.list') {
        return { templates: [...templates.values()].map(v => v.plugin.manifest.id) };
      }
      if (name === 'mini.createOrg') {
        const entry = templates.get(input.templateId);
        if (!entry) throw new Error(`Missing template: ${input.templateId}`);
        const steps = [
          { op: 'org', key: 'org', displayName: input.name },
          { op: 'node', key: 'node:business', org: { key: 'org' }, displayName: '主节点', kind: 'domain', carriesBudget: true, carriesCredentials: true },
          ...(entry.tpl.roles ?? []).map(r => ({
            op: 'role',
            key: 'role:' + r.key,
            org: { key: 'org' },
            displayName: r.displayName,
            executionScope: { key: 'node:business' },
            responsibility: r.responsibility,
            prompt: r.prompt,
            ...(r.defaultHelperRoleKey && { defaultHelperRole: { key: 'role:' + r.defaultHelperRoleKey } }),
          })),
          ...(entry.tpl.links ?? []).map(l => ({
            op: 'link',
            org: { key: 'org' },
            kind: l.kind,
            from: { key: 'role:' + l.from },
            to: { key: 'role:' + l.to },
            responsibility: '协作',
          })),
        ];
        const receipt = await host.apply(input.templateId, steps);
        return { orgId: receipt.keys.org, keys: receipt.keys };
      }
      throw new Error(`Unknown tool: ${name}`);
    },
    check(orgPluginId, query, snapshot) {
      const entry = templates.get(orgPluginId);
      if (!entry) return { allow: true };
      const { tpl } = entry;
      if (tpl.throwOnCheck) throw new Error('fixture check error');
      if (tpl.badAnswerOnCheck) return { allow: 'not-a-boolean' };
      const rules = (tpl.constraints ?? []).filter(r => r.ops.includes(query.op));
      const hKinds = tpl.hierarchyLinkKinds ?? [];
      for (const rule of rules) {
        const reason = rule.reason || 'denied';
        if (rule.direction === 'any') continue;
        if (rule.allowRaw && query.callerRoleId === 'raw') continue;
        if (rule.direction === 'none') return { allow: false, reason };
        const roleSet = new Set(snapshot.roles.filter(r => !r.archived).map(r => r.id));
        if (rule.direction === 'down') {
          for (const tid of query.targetIds) {
            if (!roleSet.has(tid) || ancestors(snapshot.relations, hKinds, tid).has(query.callerRoleId) === false) {
              return { allow: false, reason };
            }
          }
        } else if (rule.direction === 'up') {
          const callerAnc = ancestors(snapshot.relations, hKinds, query.callerRoleId);
          for (const tid of query.targetIds) {
            if (!roleSet.has(tid) || !callerAnc.has(tid)) {
              return { allow: false, reason };
            }
          }
        }
      }
      return { allow: true };
    },
  };
})();
