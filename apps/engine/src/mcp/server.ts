import type { CommandError, InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import type { MCPRequest } from '@rawdesk/contracts/tree';
import type { SessionToken } from '@rawdesk/contracts/work';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import { sameInstance, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { sessionOperations, type SessionCallPort } from '@rawdesk/command-runtime/work-ports';
import { isWorkspaceTool, localFailure } from '@rawdesk/device-transport/local';
import { mcpToolCommand, mcpToolResult, requireClaimVersion } from '../runtime/operation-groups.js';
import { invalid, sessionTool, upfrontTools, validateEnvelope, type MethodBranch, type TargetDefault } from './tool-schema.js';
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

export type SessionTargetCheck = (command: WireCommandEnvelope, session: SessionToken) => void | Promise<void>;
export interface PluginToolSource {
  list(): readonly { mcpName: string; description: string; inputSchema: Record<string, unknown>; pluginId: string; name: string }[];
  findByMcpName(mcpName: string): { pluginId: string; name: string } | undefined;
}
export function createSessionTools(groups: readonly SessionOperationGroup[], handlers: ReadonlyMap<string, Handler>, pluginTools?: PluginToolSource) {
  const byMethod = new Map<string, { check(command: WireCommandEnvelope): void; handler: Handler }>();
  const byName = new Map<string, string>();
  const targets = new Map<string, TargetDefault>();
  const baseTools: { name: string; description: string; inputSchema: Record<string, unknown>; _meta?: Record<string, unknown> }[] = [];
  for (const { operations, getValidator } of groups) {
    const schema = getValidator().schema as { $id: string; allOf: [unknown, { oneOf: MethodBranch[] }] };
    for (const item of sessionOperations(operations, method => handlers.has(method))) {
      const branch = schema.allOf[1].oneOf.find(branch => branch.properties.method.const === item.method)!;
      const { inputSchema, description, check, target } = sessionTool(branch, getValidator, schema.$id, item.operation.description);
      if (!pluginTools || (item.method !== 'tools.list' && item.method !== 'tools.call')) {
        // Claude Code reads this per-tool hint; other vendors ignore unknown _meta keys.
        baseTools.push({ name: item.mcp, description, inputSchema, ...(upfrontTools.has(item.method) && { _meta: { 'anthropic/alwaysLoad': true } }) });
        byName.set(item.mcp, item.method);
      }
      if (target) targets.set(item.method, target);
      byMethod.set(item.method, { check, handler: handlers.get(item.method)! });
    }
  }
  return {
    get tools() {
      if (!pluginTools) return baseTools;
      return [
        ...baseTools,
        ...pluginTools.list().map(tool => ({
          name: tool.mcpName,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      ];
    },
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
    case 'tools/list': return reply({ tools: tools.tools });
    case 'tools/call': {
      if (!object(params) || typeof params.name !== 'string') return rpcError(id, -32602, 'Missing tool name');
      const method = tools.byName.get(params.name);
      const pluginTool = method ? undefined : tools.pluginTools?.findByMcpName(params.name);
      if (!method && !pluginTool) return rpcError(id, -32602, 'Unknown tool');
      const args = pluginTool && params.arguments === undefined ? {} : params.arguments;
      if (!object(args)) return rpcError(id, -32602, 'Expected an object at /arguments');
      if (method) {
        for (const key of ['protocolMajor', 'method']) {
          if (Object.hasOwn(args, key)) return rpcError(id, -32602, 'Unexpected tool argument', invalid('/' + key, commandId).error);
        }
      }
      const command = pluginTool
        ? {
            commandId,
            protocolMajor: 1,
            method: 'tools.call',
            target: { deviceId: session.role.deviceId, instanceId: session.role.instanceId, worldId: session.role.worldId },
            params: { pluginId: pluginTool.pluginId, name: pluginTool.name, input: args },
          }
        : (() => {
            // Proxy request owns commandId; ignore any legacy commandId field supplied inside tool arguments.
            const { commandId: _ignoredCommandId, ...toolArgs } = args;
            const target = Object.hasOwn(toolArgs, 'target') ? undefined : tools.defaultTarget(method!, session);
            return { ...toolArgs, ...(target && { target }), commandId, protocolMajor: 1, method: method! };
          })();
      try {
        const result = await callSessionTool(tools, command as WireCommandEnvelope, session, verifyWorkspace);
        return reply({ content: [{ type: 'text', text: JSON.stringify(result) }],
          isError: object(result) && (result.status === 'failed' || result.status === 'needsReconciliation') });
      } catch (reason) {
        if (object(reason) && object(reason.error) && baseValidator('#/definitions/CommandError')(reason.error)) {
          const error = reason.error as CommandError;
          return reply({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error, ...(typeof reason.hint === 'string' && { hint: reason.hint }) }) }] });
        }
        return rpcError(id, -32603, 'Internal error');
      }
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
      const session = identity.authenticate(sessionDigest(digest), link.peer);
      if (session?.tokenDigest === treeSession?.tokenDigest) return session;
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
