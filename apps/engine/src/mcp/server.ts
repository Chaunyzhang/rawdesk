import type { CommandError, InstanceAddress, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { MCPRequest } from '@rawdesk/contracts/tree';
import type { SessionToken } from '@rawdesk/contracts/work';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import { sameInstance, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { sessionOperations, type SessionCallPort } from '@rawdesk/command-runtime/work-ports';
import { isWorkspaceTool, localFailure } from '@rawdesk/device-transport/local';
import { BUILTIN_RAW_ROLE_ID, BUILTIN_RAW_UPFRONT_TOOLS, resolveRoleUpfrontTools } from '@rawdesk/organization/world';
import { mcpToolCommand, mcpToolResult, requireClaimVersion } from '../runtime/operation-groups.js';
import {
  createDiscoveryTools, invalid, oneLineSummary, sessionTool, validateEnvelope,
  type DiscoveryToolDef, type MethodBranch, type TargetDefault,
} from './tool-schema.js';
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
type Handler = (command: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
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
  findByMcpName(mcpName: string): { pluginId: string; name: string } | undefined;
}
export type UpfrontToolsResolver = (role: RoleAddress, session?: SessionToken, tx?: TransactionReader) => readonly string[] | undefined;

const GENERIC_SEARCH_TERMS = new Set(['tool', 'tools', '工具']);

function buildSearchTerms(query: string): { terms: string[]; bonusTerms: string[]; normalized: string } {
  const normalized = query.trim().toLowerCase();
  const coreTerms = new Set<string>();
  const bonusTerms = new Set<string>();
  const singleCjk = new Set<string>();

  for (const part of normalized.split(/[\s/,，。、!！?？:：;；"'()（）【】[\]]+/).filter(Boolean)) {
    for (const rawWord of part.match(/[a-z0-9_.]+/g) ?? []) {
      const word = rawWord.replace(/^[_.]+|[_.]+$/g, '');
      if (!word) continue;
      if (GENERIC_SEARCH_TERMS.has(word)) bonusTerms.add(word);
      else coreTerms.add(word);
    }
    for (const cjk of part.match(/[\u4e00-\u9fff]+/g) ?? []) {
      if (cjk.includes('工具')) bonusTerms.add('工具');
      for (const run of cjk.split('工具').filter(Boolean)) {
        if (run.length === 1) singleCjk.add(run);
        else for (let i = 0; i < run.length - 1; i++) coreTerms.add(run.slice(i, i + 2));
      }
    }
  }

  const terms = coreTerms.size > 0
    ? [...coreTerms]
    : singleCjk.size > 0
      ? [...singleCjk]
      : [...bonusTerms];
  return { terms, bonusTerms: [...bonusTerms], normalized };
}

export function createSessionTools(
  groups: readonly SessionOperationGroup[],
  handlers: ReadonlyMap<string, Handler>,
  pluginTools?: PluginToolSource,
  upfrontForSession?: UpfrontToolsResolver,
  isActiveSession?: (tokenDigest: string) => boolean,
) {
  const byMethod = new Map<string, { check(command: WireCommandEnvelope): void; handler: Handler }>();
  const byName = new Map<string, string>();
  const targets = new Map<string, TargetDefault>();
  const baseTools: McpToolDefinition[] = [];
  const discoveryTools = createDiscoveryTools();
  const discoveryByName = new Map<string, DiscoveryToolDef>(discoveryTools.map(tool => [tool.name, tool]));
  const frozenSessionTools = new Map<string, McpToolDefinition[]>();

  for (const { operations, getValidator } of groups) {
    const schema = getValidator().schema as { $id: string; allOf: [unknown, { oneOf: MethodBranch[] }] };
    for (const item of sessionOperations(operations, method => handlers.has(method))) {
      const branch = schema.allOf[1].oneOf.find(branch => branch.properties.method.const === item.method)!;
      const { inputSchema, description, check, target } = sessionTool(branch, getValidator, schema.$id, item.operation.description);
      if (item.method !== 'tools.list' && item.method !== 'tools.call') {
        baseTools.push({ name: item.mcp, description, inputSchema });
        byName.set(item.mcp, item.method);
      }
      if (target) targets.set(item.method, target);
      byMethod.set(item.method, { check, handler: handlers.get(item.method)! });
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
      ? customUpfront
      : upfrontForSession === undefined && role?.roleId === BUILTIN_RAW_ROLE_ID
        ? BUILTIN_RAW_UPFRONT_TOOLS
        : undefined;
    const allowed = new Set(resolveRoleUpfrontTools(effectiveUpfront === undefined ? undefined : { upfrontTools: [...effectiveUpfront] }));
    const domainTools = [...baseTools, ...pluginMcpTools()].filter(tool => allowed.has(tool.name));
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
          if (!isActiveSession(digest)) frozenSessionTools.delete(digest);
        }
      }
      listed = toolsForRole(session.role, session);
      frozenSessionTools.set(session.tokenDigest, listed);
    }
    return listed;
  }

  function forgetSession(tokenDigest: string): boolean {
    return frozenSessionTools.delete(tokenDigest);
  }

  function catalogEntries() {
    const base = baseTools.map(tool => ({ tool, rawName: byName.get(tool.name) ?? tool.name }));
    const plugins = pluginTools
      ? pluginTools.list().map(tool => ({
          tool: { name: tool.mcpName, description: tool.description, inputSchema: tool.inputSchema },
          rawName: tool.name,
        }))
      : [];
    return [...base, ...plugins];
  }

  return {
    get tools(): McpToolDefinition[] {
      return [...baseTools, ...pluginMcpTools()];
    },
    toolsForRole,
    listForSession,
    forgetSession,
    catalogEntries,
    discoveryByName,
    byName, pluginTools,
    // MCP only: the address a tool call left out, taken from the authenticated session. CLI envelopes stay as sent.
    defaultTarget(method: string, session: SessionToken) {
      const { deviceId, instanceId, worldId, roleId } = session.role;
      const kind = targets.get(method);
      if (kind === 'role') return { deviceId, instanceId, worldId, roleId };
      if (kind === 'world') return { deviceId, instanceId, worldId };
      if (kind === 'instance') return { deviceId, instanceId };
      return undefined;
    },
    async call(command: WireCommandEnvelope, session: SessionToken, verifyWorkspace?: SessionTargetCheck) {
      validateEnvelope(command);
      const entry = byMethod.get(command.method);
      if (!entry) throw localFailure('ACCESS_DENIED', command.commandId);
      requireClaimVersion(command, command.commandId);
      entry.check(command);
      const { target } = command;
      if (!isWorkspaceTool(command.method) && !sameInstance(target, session.role))
        throw localFailure('INSTANCE_MISMATCH', command.commandId);
      if (target.worldId !== undefined && target.worldId !== session.role.worldId) {
        throw localFailure('ACCESS_DENIED', command.commandId);
      }
      if (isWorkspaceTool(command.method)) await verifyWorkspace?.(command, session);
      return entry.handler(command, sessionCaller(session));
    },
  };
}

function rpcError(id: unknown, code: number, message: string, data?: CommandError) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data && { data }) } };
}

async function rpc(tools: ReturnType<typeof createSessionTools>, session: SessionToken, commandId: string, body: Buffer,
  verifyWorkspace?: SessionTargetCheck) {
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
    case 'tools/list': return reply({ tools: tools.listForSession(session) });
    case 'tools/call': {
      if (!object(params) || typeof params.name !== 'string') return rpcError(id, -32602, 'Missing tool name');
      const replyCommandError = (reason: unknown) => {
        if (object(reason) && object(reason.error) && baseValidator('#/definitions/CommandError')(reason.error)) {
          const error = reason.error as CommandError;
          return reply({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error, ...(typeof reason.hint === 'string' && { hint: reason.hint }) }) }] });
        }
        return rpcError(id, -32603, 'Internal error');
      };
      const executeNamedTool = async (toolName: string, rawArgs: unknown, callCommandId: string) => {
        const method = tools.byName.get(toolName);
        const pluginTool = method ? undefined : tools.pluginTools?.findByMcpName(toolName);
        if (!method && !pluginTool) return rpcError(id, -32602, 'Unknown tool');
        const args = pluginTool && rawArgs === undefined ? {} : rawArgs;
        if (!object(args)) return rpcError(id, -32602, 'Expected an object at /arguments');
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
              const target = Object.hasOwn(args, 'target') ? undefined : tools.defaultTarget(method!, session);
              return { commandId: callCommandId, ...args, ...(target && { target }), protocolMajor: 1, method: method! };
            })();
        try {
          const result = await callSessionTool(tools, command as WireCommandEnvelope, session, verifyWorkspace);
          return reply({ content: [{ type: 'text', text: JSON.stringify(result) }],
            isError: object(result) && (result.status === 'failed' || result.status === 'needsReconciliation') });
        } catch (reason) {
          return replyCommandError(reason);
        }
      };

      const discovery = tools.discoveryByName.get(params.name);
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
          const limit = typeof rawArgs.limit === 'number' ? rawArgs.limit : 20;
          const { terms, bonusTerms, normalized } = buildSearchTerms(query);
          const ranked = terms.length === 0
            ? []
            : tools.catalogEntries()
                .map(entry => {
                  const mcpLower = entry.tool.name.toLowerCase();
                  const rawLower = entry.rawName.toLowerCase();
                  const nameHay = `${mcpLower} ${mcpLower.replaceAll('_', ' ')} ${rawLower} ${rawLower.replaceAll('.', ' ')}`;
                  const fullHay = `${nameHay} ${entry.tool.description.toLowerCase()}`;
                  let matchedCount = 0;
                  let nameHits = 0;
                  for (const term of terms) {
                    if (!fullHay.includes(term)) continue;
                    matchedCount++;
                    if (nameHay.includes(term)) nameHits++;
                  }
                  if (matchedCount === 0) return undefined;
                  let bonusHits = 0;
                  for (const bonus of bonusTerms) {
                    if (fullHay.includes(bonus)) bonusHits++;
                  }
                  const exactTier = mcpLower === normalized || rawLower === normalized ? 3
                    : mcpLower.startsWith(normalized) || rawLower.startsWith(normalized) ? 2
                    : nameHay.includes(normalized) ? 1 : 0;
                  const allMatched = matchedCount === terms.length ? 1 : 0;
                  const coverage = matchedCount / terms.length;
                  return { entry, exactTier, allMatched, coverage, nameHits, bonusHits };
                })
                .filter((item): item is NonNullable<typeof item> => item !== undefined)
                .sort((a, b) =>
                  (b.exactTier - a.exactTier) ||
                  (b.allMatched - a.allMatched) ||
                  (b.coverage - a.coverage) ||
                  (b.nameHits - a.nameHits) ||
                  (b.bonusHits - a.bonusHits) ||
                  a.entry.tool.name.localeCompare(b.entry.tool.name),
                );
          const hits = ranked.slice(0, limit).map(({ entry }) => ({
            name: entry.tool.name,
            description: oneLineSummary(entry.tool.description),
          }));
          return reply({ content: [{ type: 'text', text: JSON.stringify({ tools: hits, totalMatches: ranked.length }) }], isError: false });
        }
        if (discovery.name === 'tools_describe') {
          const names = rawArgs.names as string[];
          const byCatalog = new Map(tools.catalogEntries().map(entry => [entry.tool.name, entry.tool]));
          const described: McpToolDefinition[] = [];
          const notFound: string[] = [];
          for (const name of names) {
            const found = byCatalog.get(name);
            if (found) described.push(found);
            else notFound.push(name);
          }
          return reply({
            content: [{ type: 'text', text: JSON.stringify({ tools: described, ...(notFound.length && { notFound }) }) }],
            isError: false,
          });
        }
        const targetName = String(rawArgs.name);
        if (tools.discoveryByName.has(targetName)) {
          return replyCommandError(invalid('/name', callCommandId, 'Cannot recursively invoke discovery tools via tools_call'));
        }
        return executeNamedTool(targetName, rawArgs.arguments === undefined ? {} : rawArgs.arguments, callCommandId);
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
  return mcpToolResult(wire, await tools.call(wire, session, verifyWorkspace));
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
  const result = await rpc(tools, session, request.commandId, bytes.subarray(split + 4), verifyWorkspace);
  return result === undefined ? httpReply('202 Accepted') : httpReply('200 OK', result);
}
