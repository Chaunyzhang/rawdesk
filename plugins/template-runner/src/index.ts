import type {
  ConstraintAnswer,
  ConstraintQuery,
  InstalledPlugin,
  OrgSnapshot,
  PluginHost,
  PluginModule,
  ToolDef,
} from '@rawdesk/extensions/plugin-api';
import { checkConstraints } from './constraints.js';
import { loadTemplate } from './loader.js';
import { orgChart } from './org-chart.js';
import { templateToolError, toAddNodeSteps, toAddRoleSteps, toCreateOrgSteps } from './steps.js';
import type { LoadedTemplate } from './types.js';

export { checkConstraints, DEFAULT_CONSTRAINT_REASON } from './constraints.js';
export { parseRoleMarkdown } from './frontmatter.js';
export { loadTemplate } from './loader.js';
export { orgChart } from './org-chart.js';
export { toAddNodeSteps, toAddRoleSteps, toCreateOrgSteps } from './steps.js';
export {
  TemplateValidationError,
  type ConstraintDirection,
  type LoadedTemplate,
  type OrgChartResult,
  type OrgChartRoleNode,
  type TemplateConstraintRule,
  type TemplateDefinition,
  type TemplateHierarchyRule,
  type TemplateNodeKindDef,
  type TemplateRoleDef,
} from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireNonEmptyInputString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw templateToolError(`params.input.${field}`, `参数 ${field} 必须是非空字符串`);
  }
  return value;
}

function optionalNonEmptyInputString(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw templateToolError(`params.input.${field}`, `参数 ${field} 若传入则必须是非空字符串`);
  }
  return value;
}

function assertAllowedInputKeys(record: Record<string, unknown>, allowed: readonly string[]) {
  const set = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!set.has(key)) {
      throw templateToolError(`params.input.${key}`, `不支持的参数字段: ${key}`);
    }
  }
}

const TOOL_DEFINITIONS: ToolDef[] = [
  {
    name: 'templates.list',
    localCollaboration: true,
    description: '【待产品定】列出当前已安装的组织模板及其层种类、岗位种类和上下级规则。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'templates.createOrganization',
    localCollaboration: true,
    description: '【待产品定】按指定模板创建一个空组织，传入 templateId 和组织名称 name。',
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
  {
    name: 'templates.addNode',
    localCollaboration: true,
    description: '【待产品定】按组织所用模板的层种类往组织里添加一个层（可选挂在父层 parentNodeId 下）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        orgId: { type: 'string', minLength: 1 },
        kind: { type: 'string', minLength: 1 },
        name: { type: 'string', minLength: 1 },
        parentNodeId: { type: 'string', minLength: 1 },
      },
      required: ['orgId', 'kind', 'name'],
    },
  },
  {
    name: 'templates.addRole',
    localCollaboration: true,
    description: '按模板添加岗位及上下级和默认帮手链接。按需传 nodeId。支持继承的预装模板会为新岗沿用发起岗位的有效 Agent 任命。派单前检查 output.readiness，缺失或为未知时先核对绑定和模型。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        orgId: { type: 'string', minLength: 1 },
        kind: { type: 'string', minLength: 1 },
        nodeId: { type: 'string', minLength: 1 },
        name: { type: 'string', minLength: 1 },
      },
      required: ['orgId', 'kind'],
    },
  },
  {
    name: 'templates.orgChart',
    localCollaboration: true,
    description: '【待产品定】按组织所用的模板读取组织图（包含层级树与节点、链接信息）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        orgId: { type: 'string', minLength: 1 },
      },
      required: ['orgId'],
    },
  },
];

/** Create a template-runner PluginModule instance with isolated dependent state. */
export function createTemplateRunner(): PluginModule {
  const dependents = new Map<string, LoadedTemplate>();

  function getValidTemplate(templateId: string): LoadedTemplate {
    const loaded = dependents.get(templateId);
    if (!loaded) {
      throw templateToolError('params.input.templateId', `找不到已安装的模板插件: ${templateId}`);
    }
    return loaded;
  }

  function resolveOrgTemplate(snapshot: OrgSnapshot): LoadedTemplate {
    const pluginId = snapshot.org.plugin?.id;
    if (!pluginId) {
      throw templateToolError(
        'params.input.orgId',
        `【待产品定】组织「${snapshot.org.displayName}」未绑定模板插件，不能按模板种类操作，请使用通用组织操作。`,
      );
    }
    const loaded = dependents.get(pluginId);
    if (!loaded) {
      throw templateToolError(
        'params.input.orgId',
        `【待产品定】组织「${snapshot.org.displayName}」使用的模板插件（${pluginId}）当前未安装或不可用，无法按种类添加；装回模板后可恢复。`,
      );
    }
    return loaded;
  }

  return {
    setDependents(plugins: InstalledPlugin[]) {
      dependents.clear();
      for (const plugin of plugins) {
        dependents.set(plugin.manifest.id, loadTemplate(plugin.dir));
      }
    },

    tools(): ToolDef[] {
      return TOOL_DEFINITIONS.map(tool => ({ ...tool }));
    },

    async callTool(name: string, input: unknown, host: PluginHost): Promise<unknown> {
      if (name === 'templates.list') {
        if (input !== undefined) {
          if (!isRecord(input)) throw templateToolError('params.input', '参数必须是对象');
          assertAllowedInputKeys(input, []);
        }
        const templates = [...dependents.values()].map(({ manifest, readme, template }) => ({
          id: manifest.id,
          version: manifest.version,
          name: manifest.name,
          description: manifest.description,
          readme,
          defaultName: template.displayName,
          nodeKinds: Object.entries(template.nodeKinds).map(([kind, def]) => ({ kind, ...def })),
          roleKinds: template.roleKinds.map(role => ({
            kind: role.key,
            displayName: role.displayName,
            responsibility: role.responsibility,
            placedIn: [...role.placedIn],
            terminal: role.terminal,
          })),
          hierarchy: template.hierarchy.map(rule => ({
            from: rule.from,
            to: rule.to,
            ...(rule.responsibility !== undefined && { responsibility: rule.responsibility }),
          })),
          hierarchyLinkKinds: [...template.hierarchyLinkKinds],
          ...(template.defaultHelperRole !== undefined && { defaultHelperRole: template.defaultHelperRole }),
        }));
        return { templates };
      }

      if (name === 'templates.createOrganization') {
        if (!isRecord(input)) {
          throw templateToolError('params.input', '参数必须是对象');
        }
        assertAllowedInputKeys(input, ['templateId', 'name']);
        const templateId = requireNonEmptyInputString(input, 'templateId');
        const orgName = requireNonEmptyInputString(input, 'name');
        const loaded = getValidTemplate(templateId);
        const steps = toCreateOrgSteps(loaded, orgName);
        const receipt = await host.apply(templateId, steps);
        const orgId = receipt.keys.org;
        if (!orgId) {
          throw new Error('宿主未返回新建组织的稳定地址 keys.org');
        }
        return {
          orgId,
          displayName: orgName.trim(),
          templateId,
          version: loaded.manifest.version,
          keys: receipt.keys,
          revision: receipt.revision,
        };
      }

      if (name === 'templates.addNode') {
        if (!isRecord(input)) {
          throw templateToolError('params.input', '参数必须是对象');
        }
        assertAllowedInputKeys(input, ['orgId', 'kind', 'name', 'parentNodeId']);
        const orgId = requireNonEmptyInputString(input, 'orgId');
        const kind = requireNonEmptyInputString(input, 'kind');
        const nodeName = requireNonEmptyInputString(input, 'name');
        const parentNodeId = optionalNonEmptyInputString(input, 'parentNodeId');

        const snapshot = await host.readOrg(orgId);
        const loaded = resolveOrgTemplate(snapshot);
        const steps = toAddNodeSteps(loaded, snapshot, {
          orgId,
          kind,
          name: nodeName,
          ...(parentNodeId !== undefined && { parentNodeId }),
        });
        const receipt = await host.apply(loaded.manifest.id, steps);
        const nodeId = receipt.keys.node;
        if (!nodeId) {
          throw new Error('宿主未返回新建层的稳定地址 keys.node');
        }
        return {
          orgId,
          nodeId,
          kind,
          displayName: nodeName.trim(),
          ...(parentNodeId !== undefined && { parentNodeId }),
          revision: receipt.revision,
        };
      }

      if (name === 'templates.addRole') {
        if (!isRecord(input)) {
          throw templateToolError('params.input', '参数必须是对象');
        }
        assertAllowedInputKeys(input, ['orgId', 'kind', 'nodeId', 'name']);
        const orgId = requireNonEmptyInputString(input, 'orgId');
        const kind = requireNonEmptyInputString(input, 'kind');
        const nodeId = optionalNonEmptyInputString(input, 'nodeId');
        const roleNameInput = optionalNonEmptyInputString(input, 'name');

        const snapshot = await host.readOrg(orgId);
        const loaded = resolveOrgTemplate(snapshot);
        const built = toAddRoleSteps(loaded, snapshot, {
          orgId,
          kind,
          ...(nodeId !== undefined && { nodeId }),
          ...(roleNameInput !== undefined && { name: roleNameInput }),
        });
        const receipt = await host.apply(loaded.manifest.id, built.steps, { inheritCreatorAgentFor: 'role' });
        const roleId = receipt.keys.role;
        if (!roleId) {
          throw new Error('宿主未返回新建岗位的稳定地址 keys.role');
        }
        return {
          orgId,
          roleId,
          kind,
          displayName: built.roleName,
          ...(nodeId !== undefined && { nodeId }),
          terminal: built.terminal,
          ...(built.defaultHelperRoleId !== undefined && { defaultHelperRoleId: built.defaultHelperRoleId }),
          revision: receipt.revision,
        };
      }

      if (name === 'templates.orgChart') {
        if (!isRecord(input)) {
          throw templateToolError('params.input', '参数必须是对象');
        }
        assertAllowedInputKeys(input, ['orgId']);
        const orgId = requireNonEmptyInputString(input, 'orgId');
        const snapshot = await host.readOrg(orgId);
        const pluginId = snapshot.org.plugin?.id;
        const loaded = pluginId ? dependents.get(pluginId) : undefined;
        if (!loaded) {
          return {
            templateInstalled: false,
            org: snapshot.org,
            templateId: pluginId ?? null,
            hierarchyLinkKinds: [],
            trees: [],
            nodes: snapshot.nodes,
            roles: snapshot.roles,
            relations: snapshot.relations,
            otherLinks: snapshot.relations,
          };
        }
        return {
          templateInstalled: true,
          ...orgChart(snapshot, loaded),
        };
      }

      throw templateToolError('params.name', `未知插件工具: ${name}`, 'NOT_FOUND');
    },

    check(orgPluginId: string, query: ConstraintQuery, snapshot: OrgSnapshot): ConstraintAnswer {
      const loaded = getValidTemplate(orgPluginId);
      return checkConstraints(loaded, query, snapshot);
    },
  };
}

const defaultRunner: PluginModule = createTemplateRunner();
export default defaultRunner;
