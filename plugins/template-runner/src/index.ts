import { randomUUID } from 'node:crypto';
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
import { toApplySteps } from './steps.js';
import { TemplateValidationError, type LoadedTemplate } from './types.js';

export { checkConstraints, DEFAULT_CONSTRAINT_REASON } from './constraints.js';
export { parseRoleMarkdown, joinNonEmptyPromptParts } from './frontmatter.js';
export { loadTemplate } from './loader.js';
export { orgChart } from './org-chart.js';
export { toApplySteps } from './steps.js';
export {
  TemplateValidationError,
  type ConstraintDirection,
  type LoadedTemplate,
  type OrgChartResult,
  type OrgChartRoleNode,
  type TemplateConstraintRule,
  type TemplateDefinition,
  type TemplateEndpoint,
  type TemplateNodeDef,
  type TemplateNodeKindDef,
  type TemplateRelationDef,
  type TemplateRoleDef,
} from './types.js';

type DependentEntry =
  | { plugin: InstalledPlugin; valid: true; template: LoadedTemplate }
  | { plugin: InstalledPlugin; valid: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireNonEmptyInputString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`参数 ${field} 必须是非空字符串`);
  }
  return value;
}

function assertAllowedInputKeys(record: Record<string, unknown>, allowed: readonly string[]) {
  const set = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!set.has(key)) {
      throw new Error(`不支持的参数字段: ${key}`);
    }
  }
}

const TOOL_DEFINITIONS: ToolDef[] = [
  {
    name: 'templates.list',
    description: '【待产品定】列出当前已安装的组织模板及其介绍。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'templates.createOrganization',
    description: '【待产品定】按指定模板创建一个新组织，传入 templateId 和组织名称 name。',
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
    name: 'templates.orgChart',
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
  const dependents = new Map<string, DependentEntry>();

  function getValidTemplate(templateId: string): LoadedTemplate {
    const entry = dependents.get(templateId);
    if (!entry) {
      throw new Error(`找不到已安装的模板插件: ${templateId}`);
    }
    if (!entry.valid) {
      throw new Error(`模板插件 ${templateId} 无效: ${entry.error}`);
    }
    return entry.template;
  }

  return {
    setDependents(plugins: InstalledPlugin[]) {
      dependents.clear();
      for (const plugin of plugins) {
        try {
          const loaded = loadTemplate(plugin.dir);
          if (loaded.manifest.id !== plugin.manifest.id) {
            throw new TemplateValidationError(
              'plugin.json',
              'id',
              `清单 id (${loaded.manifest.id}) 与已登记插件 id (${plugin.manifest.id}) 不一致`,
            );
          }
          dependents.set(plugin.manifest.id, { plugin, valid: true, template: loaded });
        } catch (error) {
          dependents.set(plugin.manifest.id, {
            plugin,
            valid: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },

    tools(): ToolDef[] {
      return TOOL_DEFINITIONS.map(tool => ({ ...tool }));
    },

    async callTool(name: string, input: unknown, host: PluginHost): Promise<unknown> {
      if (name === 'templates.list') {
        if (input !== undefined) {
          if (!isRecord(input)) throw new Error('参数必须是对象');
          assertAllowedInputKeys(input, []);
        }
        const templates = [...dependents.values()].map(entry => {
          if (!entry.valid) {
            return {
              id: entry.plugin.manifest.id,
              version: entry.plugin.manifest.version,
              name: entry.plugin.manifest.name,
              description: entry.plugin.manifest.description,
              valid: false,
              error: entry.error,
            };
          }
          const { manifest, readme, template } = entry.template;
          return {
            id: manifest.id,
            version: manifest.version,
            name: manifest.name,
            description: manifest.description,
            readme,
            defaultName: template.displayName,
            nodeKinds: Object.entries(template.nodeKinds).map(([kind, def]) => ({ kind, ...def })),
            roles: template.roles.map(role => ({
              key: role.key,
              displayName: role.displayName,
              responsibility: role.responsibility,
              terminal: role.terminal,
            })),
            valid: true,
          };
        });
        return { templates };
      }

      if (name === 'templates.createOrganization') {
        if (!isRecord(input)) {
          throw new Error('参数必须是对象');
        }
        assertAllowedInputKeys(input, ['templateId', 'name']);
        const templateId = requireNonEmptyInputString(input, 'templateId');
        const orgName = requireNonEmptyInputString(input, 'name');
        const loaded = getValidTemplate(templateId);
        const steps = toApplySteps(loaded, orgName);
        const receipt = await host.apply(templateId, randomUUID(), steps);
        const orgId = receipt.keys.org;
        if (!orgId) {
          throw new Error('宿主未返回新建组织的稳定地址 keys.org');
        }
        return {
          orgId,
          displayName: orgName,
          templateId,
          version: loaded.manifest.version,
          keys: receipt.keys,
          revision: receipt.revision,
        };
      }

      if (name === 'templates.orgChart') {
        if (!isRecord(input)) {
          throw new Error('参数必须是对象');
        }
        assertAllowedInputKeys(input, ['orgId']);
        const orgId = requireNonEmptyInputString(input, 'orgId');
        const snapshot = await host.readOrg(orgId);
        const pluginId = snapshot.org.plugin?.id;
        const entry = pluginId ? dependents.get(pluginId) : undefined;
        if (!entry || !entry.valid) {
          return {
            templateInstalled: false,
            org: snapshot.org,
            templateId: pluginId ?? null,
            hierarchyLinkKinds: [],
            trees: [],
            nodes: snapshot.nodes,
            roles: snapshot.roles,
            otherLinks: snapshot.relations,
          };
        }
        return {
          templateInstalled: true,
          ...orgChart(snapshot, entry.template),
        };
      }

      throw new Error(`未知插件工具: ${name}`);
    },

    check(orgPluginId: string, query: ConstraintQuery, snapshot: OrgSnapshot): ConstraintAnswer {
      const loaded = getValidTemplate(orgPluginId);
      return checkConstraints(loaded, query, snapshot);
    },
  };
}

const defaultRunner: PluginModule = createTemplateRunner();
export default defaultRunner;
