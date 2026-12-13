import { collaborationName, isCollaborationMethod, localCollaboration } from './collaboration.js';
import { createHash } from 'node:crypto';
import type { CommandError, InstanceAddress, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { MCPRequest } from '@rawdesk/contracts/tree';
import type { SessionToken } from '@rawdesk/contracts/work';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import { sameInstance, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { sessionOperations, type SessionCallPort } from '@rawdesk/command-runtime/work-ports';
import { isWorkspaceTool, localFailure } from '@rawdesk/device-transport/local';
import { BUILTIN_RAW_ROLE_ID, BUILTIN_RAW_UPFRONT_TOOLS, rawUpfrontTools, resolveRoleUpfrontTools } from '@rawdesk/organization/world';
import { mcpToolCommand, mcpToolResult, requireClaimVersion } from '../runtime/operation-groups.js';
import {
  createDiscoveryTools, exactBuiltins, invalid, oneLineSummary, rankTools, sessionTool, toolInputExample, toolsCallArguments, validateEnvelope,
  type DiscoveryToolDef, type MethodBranch, toolDescription,
} from '@rawdesk/device-transport/tool-schema';
import type { modelReads } from './model-reads.js';
import { roleReferences } from './role-refs.js';
import { artifactProof, contextView } from './context-view.js';
import { authenticateSession, checkProxyRequest } from './identity.js';

interface Operation {
  description: string;
  callers: readonly string[];
  cli: readonly string[] | null;
  mcp: string | null;
}

export interface SessionOperationGroup {
  operations: Readonly<Record<string, Operation>>;
  getValidator: typeof baseValidator;
}
type Handler = (command: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>, graphPreview?: boolean) => Promise<unknown>;
type ObjectValue = Record<string, unknown>;

function object(value: unknown): value is ObjectValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export type SessionTargetCheck = (command: WireCommandEnvelope, session: SessionToken) => void | Promise<void>;
export interface PluginToolSource {
  list(): readonly { mcpName: string; description: string; inputSchema: Record<string, unknown>; pluginId: string; name: string }[];
  findByMcpName(mcpName: string): { pluginId: string; name: string; rawTool?: { localCollaboration?: true } } | undefined;
}
export type UpfrontToolsResolver = (role: RoleAddress, session?: SessionToken, tx?: TransactionReader) => readonly string[] | undefined;

export function createSessionTools(
  groups: readonly SessionOperationGroup[],
  handlers: ReadonlyMap<string, Handler>,
  pluginTools?: PluginToolSource,
  upfrontForSession?: UpfrontToolsResolver,
  isActiveSession?: (tokenDigest: string) => boolean,
  reads?: ReturnType<typeof modelReads>,
) {
  const byMethod = new Map<string, { check(command: WireCommandEnvelope): void; handler: Handler }>();
  const byName = new Map<string, string>();
  const definitions = new Map<string, () => ReturnType<typeof sessionTool>>();
  const baseTools: McpToolDefinition[] = [];
  const discoveryTools = createDiscoveryTools();
  const discoveryByName = new Map<string, DiscoveryToolDef>(discoveryTools.map(tool => [tool.name, tool]));
  const references = roleReferences();
  const frozenSessionTools = new Map<string, McpToolDefinition[]>();

  for (const { operations, getValidator } of groups) {
    // Listing and searching use cheap metadata. Expand a schema only when shown or called.
    let branches: Map<string, MethodBranch> | undefined;
    let file: string;
    for (const item of sessionOperations(operations, method => handlers.has(method))) {
      const method = item.method;
      const describe = () => {
        if (!branches) {
          const schema = getValidator().schema as { $id: string; allOf: [unknown, { oneOf: MethodBranch[] }] };
          file = schema.$id;
          branches = new Map(schema.allOf[1].oneOf.map(row => [row.properties.method.const, row]));
        }
        return sessionTool(branches.get(method)!, getValidator, file, item.operation.description);
      };
      if (method !== 'tools.list' && method !== 'tools.call') {
        baseTools.push({ name: item.mcp, description: toolDescription(method, item.operation.description),
          get inputSchema() {
            const schema = describe().inputSchema;
            if (method !== 'assignments.delegate') return schema;
            const fields = schema.properties;
            if (!object(fields) || !object(fields.params) || !object(fields.params.properties)) return schema;
            const params = fields.params;
            return { ...schema, properties: { ...fields, params: { ...params, properties: { ...fields.params.properties,
              toRef: { type: 'string', description: '本次 organization_read 岗位短引用，替代 to' } } } } };
          } });
        byName.set(item.mcp, method);
      }
      definitions.set(method, describe);
      byMethod.set(method, { check: command => describe().check(command), handler: handlers.get(method)! });
    }
  }

  function pluginMcpTools(): McpToolDefinition[] {
    return pluginTools
      ? pluginTools.list().map(tool => ({
          name: tool.mcpName,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }))
      : [];
  }

  // Claude Code reads anthropic/alwaysLoad; Codex and agy ignore unknown _meta keys.
  const withAlwaysLoad = (tool: McpToolDefinition): McpToolDefinition => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    _meta: { 'anthropic/alwaysLoad': true },
  });

  function toolsForRole(role?: RoleAddress, session?: SessionToken, tx?: TransactionReader): McpToolDefinition[] {
    const customUpfront = role ? upfrontForSession?.(role, session, tx) : undefined;
    const effectiveUpfront = customUpfront !== undefined
      ? (role?.roleId === BUILTIN_RAW_ROLE_ID ? rawUpfrontTools(customUpfront) : customUpfront)
      : upfrontForSession === undefined && role?.roleId === BUILTIN_RAW_ROLE_ID
        ? BUILTIN_RAW_UPFRONT_TOOLS
        : undefined;
    const allowed = new Set(resolveRoleUpfrontTools(effectiveUpfront === undefined ? undefined : { upfrontTools: [...effectiveUpfront] }));
    const domainTools = baseTools.filter(tool => allowed.has(tool.name));
    if (domainTools.length < allowed.size)
      domainTools.push(...pluginMcpTools().filter(tool => allowed.has(tool.name)));
    return [
      ...domainTools.map(withAlwaysLoad),
      ...discoveryTools.map(tool => withAlwaysLoad({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
    ];
  }

  function listForSession(session: SessionToken): McpToolDefinition[] {
    let listed = frozenSessionTools.get(session.tokenDigest);
    if (!listed) {
      if (isActiveSession) {
        for (const digest of frozenSessionTools.keys()) {
          if (!isActiveSession(digest)) forgetSession(digest);
        }
      }
      listed = toolsForRole(session.role, session);
      frozenSessionTools.set(session.tokenDigest, listed);
    }
    return listed;
  }

  function collaborationTools(session: SessionToken) {
    // Do not mutate the shared frozen list. Other clients retain the original contract.
    return listForSession(session).flatMap(tool => {
      if (tool.name === 'tools_call') return [
        { ...tool, name: collaborationName, description: '本地组织、模板、查询、派单、验收、群聊与等待用此入口。请省略 target（含 agents_bindings）。organization_apply 不传 expectedVersion。顶级派单不传 requireReview。' + tool.description },
        { ...tool, description: '需人工确认的操作用此入口。组织、模板、群聊、派单和验收用 tools_collaborate，参数错请修正原调用。' },
      ];
      if (tool.name === 'tools_describe') return [{ ...tool, description: '按名查参数和调用示例，按返回的入口调用。' }];
      // Narrow calls must go through the checked entry, not a second preloaded write tool.
      if (isCollaborationMethod(byName.get(tool.name)) && tool.name !== 'organization_read') return [];
      if (tool.name === collaborationName || (tool.name === 'organization_read' && !byName.has(tool.name))) return [];
      return [tool];
    });
  }

  function forgetSession(tokenDigest: string): boolean {
    reads?.forget(tokenDigest);
    references.forget(tokenDigest);
    return frozenSessionTools.delete(tokenDigest);
  }

  const base = baseTools.map(tool => ({ tool, rawName: byName.get(tool.name) ?? tool.name }));
  const builtin = new Map(baseTools.map(tool => [tool.name, tool]));
  function example(tool: McpToolDefinition): { tools_call?: ObjectValue & { name: string } } {
    const input = toolInputExample(tool.inputSchema, byName.get(tool.name));
    if (!input) return {};
    const { name } = tool;
    return { tools_call: byName.has(name) ? { name, ...input } : { name, arguments: input } };
  }

  function search(query: string, limit: number) {
    const hits = exactBuiltins(query, builtin) ?? rankTools([...base, ...(pluginTools?.list() ?? []).map(item => ({
      tool: { name: item.mcpName, description: item.description, inputSchema: item.inputSchema }, rawName: item.name,
    }))], query).map(hit => hit.entry.tool);
    // Keep keyword results cheap. Show a ready call for an exact name or a
    // parameterless plugin (notably templates_list) without expanding unrelated schemas.
    const exact = query.trim().toLowerCase();
    return { totalMatches: hits.length, tools: hits.slice(0, limit).map(tool => {
      const show = tool.name.toLowerCase() === exact || (!byName.has(tool.name) &&
        object(tool.inputSchema.properties) && !Object.keys(tool.inputSchema.properties).length);
      return { name: tool.name, description: oneLineSummary(tool.description), ...(show && example(tool)) };
    }) };
  }

  function describeMany(names: string[]) {
    let plugins: Map<string, McpToolDefinition> | undefined;
    const tools: (McpToolDefinition & ReturnType<typeof example>)[] = [], notFound: string[] = [];
    for (const name of names) {
      // One snapshot per request. An install or removal is visible on the next
      // call, even if the current role's upfront list was frozen at startup.
      const found = builtin.get(name) ??
        (plugins ??= new Map(pluginMcpTools().map(tool => [tool.name, tool]))).get(name);
      if (found) tools.push({ ...found, ...example(found) });
      else notFound.push(name);
    }
    return { tools, ...(notFound.length && { notFound }) };
  }

  return {
    get tools(): McpToolDefinition[] {
      return [...baseTools, ...pluginMcpTools()];
    },
    toolsForRole,
    listForSession, collaborationTools,
    forgetSession,
    search, describeMany,
    supportsCollaboration(name: string) {
      const method = byName.get(name);
      return method ? isCollaborationMethod(method) : pluginTools?.findByMcpName(name)?.rawTool?.localCollaboration === true;
    },
    describe(name: string) { return describeMany([name]).tools[0]; },
    discoveryByName,
    byName, pluginTools,
    // MCP only: the address a tool call left out, taken from the authenticated session. CLI envelopes stay as sent.
    defaultTarget(method: string, session: SessionToken, params?: unknown) {
      const { deviceId, instanceId, worldId, roleId } = session.role;
      const kind = definitions.get(method)?.().target;
      // A named conversation can be read from the caller's own mailbox. Never
      // infer another participant or widen an untargeted read to all mail.
      const ownConversation = method === 'conversation.read' && object(params) &&
        typeof params.conversationId === 'string' && params.conversationId.trim() !== '';
      if (kind === 'role' || ownConversation) return { deviceId, instanceId, worldId, roleId };
      if (kind === 'world') return { deviceId, instanceId, worldId };
      if (kind === 'instance') return { deviceId, instanceId };
      return undefined;
    },
    async call(command: WireCommandEnvelope, session: SessionToken, verifyWorkspace?: SessionTargetCheck, summarize = false, waitMs?: number) {
      validateEnvelope(command);
      const entry = byMethod.get(command.method);
      if (!entry) throw localFailure('ACCESS_DENIED', command.commandId);
      requireClaimVersion(command, command.commandId);
      command = references.resolve(command, session);
      entry.check(command);
      if (command.method === 'assignments.returnForRework' && command.params.messageId === undefined) {
        // Mirror the role's receipt key so retries rebuild the same wire command, even after token renewal.
        const key = [command.method, session.role.worldId, session.execution.deviceId, session.role.roleId,
          session.occupancyGeneration, command.commandId];
        const messageId = createHash('sha256').update(JSON.stringify(key)).digest('base64url');
        command = { ...command, params: { ...command.params, messageId } };
      }
      const { target } = command;
      if (!isWorkspaceTool(command.method) && !sameInstance(target, session.role))
        throw localFailure('INSTANCE_MISMATCH', command.commandId);
      if (target.worldId !== undefined && target.worldId !== session.role.worldId) {
        throw localFailure('ACCESS_DENIED', command.commandId);
      }
      const waitable = (command.method === 'occupancy.status' && !Object.keys(command.params).length) ||
        (command.method === 'assignments.read' && typeof command.params.assignmentId === 'string');
      if (waitMs !== undefined && !waitable)
        throw invalid('/waitMs', command.commandId, 'Only a plain occupancy_status or local assignments_read can wait');
      if (isWorkspaceTool(command.method)) await verifyWorkspace?.(command, session);
      const load = async () => mcpToolResult(command, summarize && command.method === 'memory.graph'
        ? await entry.handler(command, sessionCaller(session), true) : await entry.handler(command, sessionCaller(session)));
      if (waitable && reads && (summarize || waitMs !== undefined))
        return reads.read(command, session, load, waitMs, isActiveSession, !summarize);
      const result = await load();
      if (!summarize) return result;
      const view = contextView(command, result, session.role);
      return command.method === 'organization.read' ? references.present(view, session) : view;
    },
  };
}

function correctionHint({ method, params }: WireCommandEnvelope, location: string) {
  switch (location) {
    case 'assignment.assignee': return '交付人和本单经办岗不符。核对原单、领取或正式转交记录，勿代交。';
    case 'assignment.requiredReviews': return '指定子单验收缺失或已换版。查本单 dependencyReview，先补齐依据，已交的旧版须退回重交。';
    case 'assignment.alreadyDelivered': return '已有交付，不能补加先验要求。需要变更时先退回原单。';
    case 'params.toVersion': return '目标岗位已变化，请重新查看 organization_read。';
    case 'params.parentAssignmentId':
      return params.parentAssignmentId === undefined
        ? '顶级派单请省略 requireReview 和 parentVersion。只有子单才填你经办的 parentAssignmentId。'
        : '核对你经办的本地原单号。勿用当前消息号或其他岗位的单号。';
    case 'params.acceptance':
      if (method === 'assignments.putTodo') return '验收需顶层 expectedVersion=0、params.status="accepted" 和非空 params.acceptance（核验依据）。';
      break;
    case 'params.stateVersion':
      if (method === 'assignments.deliver') return '核对 assignments_read。params.stateVersion 取 state.version，顶层 expectedVersion 才取 version。';
      break;
    case 'expectedVersion':
      if (method === 'occupancy.selectAgent') return '核对 agents_bindings 中同一岗位、同一范围的 bindingVersion 和 occupancyGeneration，勿覆盖他人已改的绑定。';
      break;
    default:
      if (location.includes('executionScope')) return '普通节点用世界范围。只有承载预算或凭据的节点才能作为 node 执行范围。';
  }
}

function rpcError(id: unknown, code: number, message: string, data?: CommandError) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data && { data }) } };
}

async function rpc(tools: ReturnType<typeof createSessionTools>, session: SessionToken, commandId: string, body: Buffer,
  verifyWorkspace?: SessionTargetCheck, collaboration = false) {
  let msg: unknown;
  try { msg = JSON.parse(body.toString('utf8')); } catch { return rpcError(null, -32700, 'Parse error'); }
  if (!object(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(null, -32600, 'Invalid request');
  const { id, params } = msg;
  if (id === undefined && msg.method.startsWith('notifications/')) return;
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return rpcError(null, -32600, 'Invalid request id');
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  switch (msg.method) {
    case 'initialize':
      if (!object(params) || typeof params.protocolVersion !== 'string' || !object(params.capabilities) ||
          !object(params.clientInfo)) return rpcError(id, -32602, 'Invalid initialize parameters');
      return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'RawDesk', version: '1' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: collaboration ? tools.collaborationTools(session) : tools.listForSession(session) });
    case 'tools/call': {
      if (!object(params) || typeof params.name !== 'string') return rpcError(id, -32602, 'Missing tool name');
      const narrow = params.name === collaborationName;
      if (narrow && !collaboration) return rpcError(id, -32602, 'Unknown tool');
      const routeExample = (entry: { name: string; tools_call?: ObjectValue }) => {
        if (!tools.supportsCollaboration(entry.name)) return entry;
        if (!entry.tools_call) return { ...entry, via: collaborationName };
        const { tools_call, ...description } = entry;
        return { ...description, [collaborationName]: tools_call };
      };
      const replyCommandError = (reason: unknown, pluginName?: string) => {
        if (object(reason) && object(reason.error) && baseValidator('#/definitions/CommandError')(reason.error)) {
          const error = reason.error as CommandError;
          const correction = pluginName && error.code === 'INVALID_ARGUMENT' ? tools.describe(pluginName)?.tools_call : undefined;
          return reply({ isError: true, content: [{ type: 'text', text: JSON.stringify({
            error, ...(typeof reason.hint === 'string' && { hint: reason.hint }), ...(correction && { [narrow ? collaborationName : 'tools_call']: correction }),
          }) }] });
        }
        return rpcError(id, -32603, 'Internal error');
      };
      const executeNamedTool = async (toolName: string, rawArgs: unknown, callCommandId: string, viaDiscovery = false) => {
        const method = tools.byName.get(toolName);
        const pluginTool = method ? undefined : tools.pluginTools?.findByMcpName(toolName);
        if (!method && !pluginTool) return rpcError(id, -32602, 'Unknown tool');
        const input = pluginTool && rawArgs === undefined ? {} : rawArgs;
        if (!object(input)) return rpcError(id, -32602, 'Expected an object at /arguments');
        const fullResult = viaDiscovery && input.fullResult === true;
        const waitMs = viaDiscovery && typeof input.waitMs === 'number' ? input.waitMs : undefined;
        try {
          const args = viaDiscovery ? toolsCallArguments(input, method, callCommandId) : input;
          if (narrow && method === 'agents.bindings' && object(args.target) &&
              (!Object.hasOwn(args.target, 'worldId') || Object.hasOwn(args.target, 'roleId'))) {
            return replyCommandError(invalid('/target', callCommandId,
              'agents_bindings 查询当前世界请省略 target。返回岗位列表后按 roleId 找岗位，无需逐岗查询。'));
          }
          if (narrow && method === 'organization.apply' && Object.hasOwn(args, 'expectedVersion')) {
            return replyCommandError(invalid('/expectedVersion', callCommandId,
              'organization_apply 用 params.requestId 标识本次创建，省略 expectedVersion。'));
          }
          if (method) {
            for (const key of ['protocolMajor', 'method']) {
              if (Object.hasOwn(args, key)) return rpcError(id, -32602, 'Unexpected tool argument', invalid('/' + key, callCommandId).error);
            }
          }
          const command = pluginTool
            ? {
                commandId: callCommandId,
                protocolMajor: 1,
                method: 'tools.call',
                target: { deviceId: session.role.deviceId, instanceId: session.role.instanceId, worldId: session.role.worldId },
                params: { pluginId: pluginTool.pluginId, name: pluginTool.name, input: args },
              }
            : (() => {
                // A bare no-argument read (including arguments: {}) is still a read.
                // Do not misclassify a missing envelope as an approval requirement.
                const noInput = method === 'organization.read' || method === 'agents.list' ||
                  method === 'agents.bindings' || method === 'assignments.list';
                const defaults = noInput && !Object.hasOwn(args, 'params') ? { params: {} } : {};
                let target = Object.hasOwn(args, 'target') ? undefined : tools.defaultTarget(method!, session, args.params);
                // Only self-scoped calls can complete an exact same-world address.
                // Never "fix" another role, a partial address or a foreign world.
                if (narrow && object(args.target) && Object.keys(args.target).length === 3 &&
                    args.target.deviceId === session.role.deviceId && args.target.instanceId === session.role.instanceId &&
                    args.target.worldId === session.role.worldId) {
                  const own = tools.defaultTarget(method!, session, args.params);
                  if (own && 'roleId' in own) target = own;
                }
                return { commandId: callCommandId, ...defaults, ...args, ...(target && { target }), protocolMajor: 1, method: method! };
              })();
          if (narrow && !localCollaboration(command, session, pluginTool?.rawTool?.localCollaboration === true)) {
            if (isCollaborationMethod(method)) {
              return replyCommandError(invalid('/params', callCommandId,
                '先用 tools_describe 核对参数，修正后仍用 tools_collaborate。跨设备、附件、权限变更等另需授权。'));
            }
            return replyCommandError(invalid('/name', callCommandId, '该工具不在本地协作范围，需走 tools_call 授权。'));
          }
          const wire = command as WireCommandEnvelope;
          const result = await tools.call(mcpToolCommand(wire), session, verifyWorkspace, !fullResult, waitMs);
          // Only redirect our generated follow-up hint. Never rewrite stored bodies.
          const shown = collaboration && object(result) && result.view === 'summary' &&
            result.expand === 'tools_call(fullResult=true)' && tools.supportsCollaboration(toolName)
            ? { ...result, expand: collaborationName + '(fullResult=true)' } : result;
          const location = object(result) && object(result.error) && (result.error.code === 'INVALID_ARGUMENT' || result.error.code === 'WRITE_CONFLICT') &&
              typeof result.error.location === 'string' ? result.error.location : undefined;
          const hint = location && correctionHint(wire, location);
          const correction = pluginTool && viaDiscovery && location?.startsWith('params.input')
            ? tools.describe(toolName)?.tools_call : undefined;
          const content = [{ type: 'text', text: JSON.stringify(hint || correction
            ? { ...result as object, ...(hint && { hint }), ...(correction && { [narrow ? collaborationName : 'tools_call']: correction }) } : shown) }];
          // Keep the raw chunk intact for clients that decode it. The model still
          // gets evidence from the same authorized bytes, without copying Base64.
          const proof = fullResult && wire.method === 'artifacts.read' ? artifactProof(result) : undefined;
          if (proof) content.push({ type: 'text', text: JSON.stringify(proof) });
          return reply({ content, isError: (proof && 'status' in proof && proof.status === 'failed') ||
            (object(result) && (result.status === 'failed' || result.status === 'needsReconciliation')) });
        } catch (reason) {
          return replyCommandError(reason, pluginTool && viaDiscovery ? toolName : undefined);
        }
      };

      const discovery = tools.discoveryByName.get(narrow ? 'tools_call' : params.name);
      if (discovery) {
        const rawArgs = params.arguments === undefined ? {} : params.arguments;
        if (!object(rawArgs)) return rpcError(id, -32602, 'Expected an object at /arguments');
        const callCommandId = typeof rawArgs.commandId === 'string' && rawArgs.commandId.length > 0 ? rawArgs.commandId : commandId;
        try {
          discovery.validate(rawArgs, callCommandId);
        } catch (reason) {
          return replyCommandError(reason);
        }
        if (discovery.name === 'tools_search') {
          const query = String(rawArgs.query);
          const limit = typeof rawArgs.limit === 'number' ? rawArgs.limit : 5;
          const result = tools.search(query, limit);
          return reply({ content: [{ type: 'text', text: JSON.stringify(collaboration ? { ...result, tools: result.tools.map(routeExample) } : result) }], isError: false });
        }
        if (discovery.name === 'tools_describe') {
          const result = tools.describeMany(rawArgs.names as string[]);
          return reply({ content: [{ type: 'text', text: JSON.stringify(collaboration ? { ...result, tools: result.tools.map(routeExample) } : result) }], isError: false });
        }
        const targetName = String(rawArgs.name);
        if (targetName === collaborationName || tools.discoveryByName.has(targetName)) {
          return replyCommandError(invalid('/name', callCommandId, 'Cannot recursively invoke discovery tools via tools_call'));
        }
        return executeNamedTool(targetName, rawArgs, callCommandId, true);
      }

      return executeNamedTool(params.name, params.arguments, commandId);
    }
    default: return rpcError(id, -32601, 'Method not found');
  }
}

function httpReply(status: string, json?: unknown) {
  const body = json === undefined ? '' : JSON.stringify(json);
  const headers = 'HTTP/1.1 ' + status + '\r\nContent-Type: application/json\r\nContent-Length: ' + Buffer.byteLength(body);
  return Buffer.from(headers + '\r\n\r\n' + body).toString('base64');
}

export async function callSessionTool(tools: ReturnType<typeof createSessionTools>, command: WireCommandEnvelope,
  session: SessionToken, verifyWorkspace?: SessionTargetCheck) {
  const wire = mcpToolCommand(command);
  return tools.call(wire, session, verifyWorkspace);
}

export function callCli(tools: ReturnType<typeof createSessionTools>, identity: Pick<SessionCallPort, 'authenticate'>,
  secret: string, peer: InstanceAddress, local: InstanceAddress, command: WireCommandEnvelope, verifyWorkspace?: SessionTargetCheck) {
  return callSessionTool(tools, command, authenticateSession(identity, secret, peer, local, command?.commandId), verifyWorkspace);
}

export function createSessionServer(tools: ReturnType<typeof createSessionTools>,
  identity: Pick<SessionCallPort, 'authenticate' | 'revoke'>, link: AuthenticatedRoundLink, verifyWorkspace?: SessionTargetCheck) {
  async function handleHttp(request: MCPRequest, treeSession: SessionToken | undefined) {
    return sessionHttpReply(tools, request, digest => {
      const incoming = sessionDigest(digest);
      const session = identity.authenticate(incoming, link.peer);
      if (session?.tokenDigest === treeSession?.tokenDigest) return session;
      // Only this tree's own revoked token clears its frozen tool list; a stray path must not.
      if (treeSession && !session && incoming === treeSession.tokenDigest) tools.forgetSession(treeSession.tokenDigest);
    }, verifyWorkspace);
  }

  // The receiver looks up this MCP endpoint by the authenticated link's local/peer pair
  // and request.tree (including its launch and generation). An unknown tree has no binding.
  async function forward(request: MCPRequest, treeSession: SessionToken | undefined) {
    checkProxyRequest(link, request);
    const bytesBase64 = await handleHttp(request, treeSession);
    return { kind: 'tree.mcpReply' as const, header: { ...request.header, sender: link.local, receiver: link.peer },
      tree: request.tree, sequence: request.sequence, commandId: request.commandId, bytesBase64 };
  }
  return { ...identity, forward } satisfies SessionCallPort;
}

// The remote proxy path is represented by its digest over the paired link.
// The same parser and tool handlers serve both forms of the request.
export async function sessionHttpReply(tools: ReturnType<typeof createSessionTools>,
  request: Pick<MCPRequest, 'bytesBase64' | 'commandId'>, authenticatePath: (path: string) => SessionToken | undefined,
  verifyWorkspace?: SessionTargetCheck) {
  const bytes = Buffer.from(request.bytesBase64, 'base64');
  const split = bytes.indexOf('\r\n\r\n');
  const start = bytes.subarray(0, bytes.indexOf('\r\n')).toString('ascii');
  const line = /^(\S+) \/([^/?\s]+) HTTP\/1\.[01]$/.exec(start);
  if (!line || split < 0) return httpReply('400 Bad Request');
  const session = authenticatePath(line[2]!);
  if (!session) return httpReply('403 Forbidden');
  if (line[1] !== 'POST') return httpReply('405 Method Not Allowed');
  const collaboration = /(?:^|\r\n)x-rawdesk-collaboration:[ \t]*1[ \t]*(?:\r\n|$)/i.test(bytes.toString('latin1', 0, split));
  const result = await rpc(tools, session, request.commandId, bytes.subarray(split + 4), verifyWorkspace, collaboration);
  return result === undefined ? httpReply('202 Accepted') : httpReply('200 OK', result);
}
