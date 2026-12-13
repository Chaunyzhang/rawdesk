import { expect, it, vi } from 'vitest';
import { createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { localCollaboration } from '../../src/mcp/collaboration.js';
import { groups } from '../../src/runtime/readers.js';

const execution = { deviceId: 'host', instanceId: 'engine' };
const world = { ...execution, worldId: 'world' };
const role = { ...world, roleId: 'raw' };
const session = { role, execution, sessionId: 'session', occupancyGeneration: 1,
  scope: 'world' as const, worldId: world.worldId, tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 },
  tokenDigest: '0'.repeat(64), revoked: false };

function harness() {
  const run = vi.fn(async () => ({ status: 'applied', commitSequence: 1, result: {} }));
  const methods = ['organization.apply','organization.read','assignments.delegate','assignments.read',
    'assignments.deliver','occupancy.selectAgent','tools.call','conversation.send','agents.bindings','wakeups.wait'];
  const tools = createSessionTools(groups, new Map(methods.map(method => [method, run])), {
    list: () => [],
    findByMcpName: name => ['internal', 'other'].includes(name)
      ? { name, pluginId: 'test', rawTool: name === 'internal' ? { localCollaboration: true } : {} } : undefined,
  });
  let id = 0;
  const rpc = async (method: string, params: unknown, optIn = true, auth = true) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params });
    const http = 'POST /token HTTP/1.1\r\n' + (optIn ? 'x-rawdesk-collaboration: 1\r\n' : '') +
      'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
    const wire = await sessionHttpReply(tools, { bytesBase64: Buffer.from(http).toString('base64'), commandId: 'proxy-'+id },
      () => auth ? session : undefined);
    const [header, json] = Buffer.from(wire,'base64').toString().split('\r\n\r\n');
    if (!auth) return header;
    return JSON.parse(json!);
  };
  const call = async (args: unknown, opt = true) => rpc('tools/call', { name:'tools_collaborate', arguments:args }, opt);
  return { run, rpc, call };
}

it('isolates discovery per request, uses the authenticated route and advertises the right examples', async () => {
  const { rpc, call, run } = harness();
  const listed = async (opt: boolean) => (await rpc('tools/list', {}, opt)).result.tools.map((x: {name:string}) => x.name);
  const initial = await listed(false);
  expect(initial).not.toContain('tools_collaborate');
  expect(await listed(true)).toEqual(expect.arrayContaining(['tools_call','tools_collaborate','organization_read']));
  expect(await listed(true)).not.toContain('assignments_delegate');
  expect(await listed(false)).toEqual(initial);
  expect(await rpc('tools/list', {}, true, false)).toContain('403 Forbidden');
  const read = { name:'assignments_read', params:{assignmentId:'order'} };
  const docs = await rpc('tools/call', {name:'tools_describe',arguments:{names:[read.name]}});
  expect(JSON.parse(docs.result.content[0].text).tools[0]).toMatchObject({tools_collaborate:{name:read.name}});
  expect((await call(read,false)).error).toBeDefined();
  expect((await call(read)).result.isError).toBe(false);
  expect(run).toHaveBeenCalledOnce();
});

it('treats empty read arguments as no input, and only completes a matching self target', async () => {
  const { call, run } = harness();
  for (const input of [{}, {arguments:{}}, {params:{}}]) {
    expect((await call({name:'organization_read',...input})).result.isError).toBe(false);
  }
  const delegate = {name:'assignments_delegate',params:{task:'t',prompt:'p',baseRoleId:'base'}};
  expect((await call({...delegate,target:world})).result.isError).toBe(false);
  expect(run.mock.calls.at(-1)).toMatchObject([expect.objectContaining({target:role}),expect.anything()]);
  expect((await call({...delegate,target:{...world,worldId:'other'}})).result.isError).toBe(true);
  expect((await call({name:'assignments_read',arguments:{}})).result.isError).toBe(true);
  for (const target of [role,execution]) {
    const result = await call({name:'agents_bindings',target,params:{}});
    expect(JSON.parse(result.result.content[0].text).hint).toContain('省略 target');
  }
  const apply = await call({name:'organization_apply',params:{},expectedVersion:0});
  expect(JSON.parse(apply.result.content[0].text).hint).toContain('requestId');
  expect(run).toHaveBeenCalledTimes(4);
});

it('never accepts a generic, recursive, cross-world or sensitive action via local collaboration', async () => {
  const { call, run } = harness();
  for (const args of [
    {name:'other',arguments:{localCollaboration:true}},
    {name:'tools_call',params:{name:'internal'}},
    {name:'tools_collaborate',params:{name:'internal'}},
    {name:'occupancy_select_agent',params:{}},
    {name:'assignments_read',target:{...role,worldId:'elsewhere'},params:{assignmentId:'x'}},
    {name:'conversation_send',params:{recipients:[{...role,instanceId:'elsewhere'}]}},
    {name:'assignments_deliver',params:{artifacts:[{}]}},
    {name:'organization_apply',params:{steps:[{op:'role',executionScope:'world',permissionTags:['admin']}]}},
    {name:'organization_apply',params:{steps:[{op:'node',carriesCredentials:true}]}},
    {name:'organization_apply',params:{steps:[{op:'archive'}]}},
  ]) {
    const result = await call(args);
    expect(result.error || result.result.isError, JSON.stringify(args)).toBeTruthy();
  }
  expect(run).not.toHaveBeenCalled();
  expect((await call({name:'internal',arguments:{}})).result.isError).toBe(false);
  expect(run).toHaveBeenCalledOnce();
});

it('permits local creation, text and delivery waits; leaves approvals to the original handlers', () => {
  const allow = (method:string,params:object) => localCollaboration({method,target:world,params},session,false);
  expect(allow('organization.apply',{steps:[{op:'org'},{op:'node',carriesCredentials:false},{op:'role',executionScope:'world'}]})).toBe(true);
  expect(allow('wakeups.wait',{condition:{kind:'delivery'}})).toBe(true);
  expect(allow('conversation.send',{mentions:[role],body:'hello'})).toBe(true);
  expect(allow('conversation.send',{destination:role,message:{}})).toBe(false);
  expect(allow('conversation.deliveryStatus',{source:execution})).toBe(false);
  expect(allow('assignments.deliver',{original:{},delivery:{}})).toBe(false);
  expect(allow('assignments.read',{original:{}})).toBe(false);
  expect(allow('assignments.delegate',{workspace:{ownerDeviceId:'other'}})).toBe(false);
  expect(allow('assignments.putTodo',{todoId:'accept:id',status:'accepted'})).toBe(true);
  expect(allow('assignments.putTodo',{todoId:'ordinary',status:'accepted'})).toBe(false);
  for (const method of ['workspaces.write','approvals.decide','inbox.reply','tools.call','occupancy.selectAgent','organization.archive'])
    expect(allow(method,{})).toBe(false);
});
