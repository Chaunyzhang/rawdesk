import type { CommandError, InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import type { MCPRequest } from '@rawdesk/contracts/tree';
import type { SessionToken } from '@rawdesk/contracts/work';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import { sameInstance, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { sessionOperations, type SessionCallPort } from '@rawdesk/command-runtime/work-ports';
import { isWorkspaceTool, localFailure } from '@rawdesk/device-transport/local';
import { authenticateSession, checkProxyRequest } from './identity.js';

interface Operation {
  description: string;
  callers: readonly string[];
  cli: readonly string[] | null;
  mcp: string | null;
  target: string;
  params: string;
}

export interface SessionOperationGroup {
  operations: Readonly<Record<string, Operation>>;
  getValidator: typeof baseValidator;
}
type Handler = (command: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
type Validator = ReturnType<typeof baseValidator>;
type ObjectValue = Record<string, unknown>;

function object(value: unknown): value is ObjectValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(location: string, commandId: string) {
  const { error } = localFailure('INVALID_ARGUMENT', commandId);
  return { error: { ...error, location } };
}

function validate(check: Validator, value: unknown, id: string) {
  if (check(value)) return;
  const issue = check.errors![0]!;
  const property = issue.params.missingProperty ?? issue.params.additionalProperty;
  const suffix = typeof property === 'string' ? '/' + property.replaceAll('~', '~0').replaceAll('/', '~1') : '';
  throw invalid(issue.instancePath + suffix || '/', id);
}

// MCP clients do not have the contracts package. Inline the referenced definitions from
// the same registered AJV group, resolving nested references relative to their source file.
function toolSchema(operation: Operation, file: string, get: typeof baseValidator, required: readonly string[]) {
  const definitions: ObjectValue = {};
  const recursive = new Map<string, string>();
  const visiting = new Set<string>();
  function expand(schema: unknown, source: string): unknown {
    if (Array.isArray(schema)) return schema.map(item => expand(item, source));
    if (!object(schema)) return schema;
    if (typeof schema.$ref === 'string') {
      const ref = schema.$ref.startsWith('#') ? source + schema.$ref : schema.$ref;
      if (visiting.has(ref)) {
        const name = recursive.get(ref) ?? 'ref' + recursive.size;
        recursive.set(ref, name);
        return { $ref: '#/definitions/' + name };
      }
      visiting.add(ref);
      const [document, pointer] = ref.split('#');
      let target: unknown = get(document!).schema;
      for (const part of (pointer ?? '').split('/').slice(1)) {
        if (Array.isArray(target)) target = target[Number(part)];
        else if (object(target)) target = target[part.replaceAll('~1', '/').replaceAll('~0', '~')];
        else throw new Error('Invalid contract reference ' + ref);
      }
      if (target === undefined) throw new Error('Unknown contract reference ' + ref);
      const expanded = expand(target, document!);
      visiting.delete(ref);
      const name = recursive.get(ref);
      if (name === undefined) return expanded;
      definitions[name] = expanded;
      return { $ref: '#/definitions/' + name };
    }
    return Object.fromEntries(Object.entries(schema).map(([key, val]) => [key, expand(val, source)]));
  }
  const properties = { target: expand({ $ref: operation.target }, file), params: expand({ $ref: operation.params }, file),
    commandId: headerFields.commandId, expectedVersion: headerFields.expectedVersion };
  return { type: 'object', additionalProperties: false, required: ['target', 'params', ...required], properties,
    ...(recursive.size && { definitions }) };
}

const envelope = baseValidator('#/definitions/CommandEnvelope');
const headerFields = (envelope.schema as { properties: ObjectValue }).properties;

export type SessionTargetCheck = (command: WireCommandEnvelope, session: SessionToken) => void | Promise<void>;
export function createSessionTools(groups: readonly SessionOperationGroup[], handlers: ReadonlyMap<string, Handler>) {
  const byMethod = new Map<string, { branch: Validator; handler: Handler }>();
  const byName = new Map<string, string>();
  const tools = [];
  for (const { operations, getValidator } of groups) {
    const schema = getValidator().schema as { $id: string; allOf: [unknown, { oneOf: {
      properties: { method: { const: string } }; required?: string[];
    }[] }] };
    for (const item of sessionOperations(operations, method => handlers.has(method))) {
      const index = schema.allOf[1].oneOf.findIndex(branch => branch.properties.method.const === item.method);
      const branch = schema.allOf[1].oneOf[index]!;
      tools.push({ name: item.mcp, description: item.operation.description,
        inputSchema: toolSchema(item.operation, schema.$id, getValidator, branch.required ?? []) });
      byName.set(item.mcp, item.method);
      byMethod.set(item.method, { branch: getValidator('#/allOf/1/oneOf/' + index), handler: handlers.get(item.method)! });
    }
  }
  return {
    tools, byName,
    async call(command: WireCommandEnvelope, session: SessionToken, verifyWorkspace?: SessionTargetCheck) {
      validate(envelope, command, command?.commandId);
      const entry = byMethod.get(command.method);
      if (!entry) throw localFailure('ACCESS_DENIED', command.commandId);
      if (command.method === 'assignments.claim' && command.expectedVersion === undefined) {
        throw { error: { code: 'WRITE_CONFLICT', location: 'expectedVersion', retry: 'reconcileFirst', correlationId: command.commandId } };
      }
      validate(entry.branch, command, command.commandId);
      const { target } = command;
      if (!isWorkspaceTool(command.method) && !sameInstance(target, session.role))
        throw localFailure('INSTANCE_MISMATCH', command.commandId);
      if (target.companyId !== undefined && target.companyId !== session.role.companyId) {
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
      if (!method) return rpcError(id, -32602, 'Unknown tool');
      const args = params.arguments;
      if (!object(args)) return rpcError(id, -32602, 'Expected an object at /arguments');
      for (const key of ['protocolMajor', 'method']) {
        if (Object.hasOwn(args, key)) return rpcError(id, -32602, 'Unexpected tool argument', invalid('/' + key, commandId).error);
      }
      const command = { commandId, ...args, protocolMajor: 1, method };
      try {
        const wire = command as WireCommandEnvelope;
        if (method === 'conversation.readRounds' && object(wire.params) &&
            wire.params.maxBytes === undefined) {
          wire.params = { ...wire.params, maxBytes: 16000 };
        }
        const result = await tools.call(wire, session, verifyWorkspace);
        return reply({ content: [{ type: 'text', text: JSON.stringify(result) }],
          isError: object(result) && (result.status === 'failed' || result.status === 'needsReconciliation') });
      } catch (reason) {
        if (object(reason) && object(reason.error) && baseValidator('#/definitions/CommandError')(reason.error)) {
          const error = reason.error as CommandError;
          return reply({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error }) }] });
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

export function callCli(tools: ReturnType<typeof createSessionTools>, identity: Pick<SessionCallPort, 'authenticate'>,
  secret: string, peer: InstanceAddress, local: InstanceAddress, command: WireCommandEnvelope, verifyWorkspace?: SessionTargetCheck) {
  return tools.call(command, authenticateSession(identity, secret, peer, local, command?.commandId), verifyWorkspace);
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
