import { expect, it } from 'vitest';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { createSessionTools, sessionHttpReply } from '../../../src/mcp/server.js';
import { groups } from '../../../src/runtime/readers.js';
import { business, editor, host, world } from '../../stage-2/task-4/fixture.js';

it('exposes Chinese guidance for inbox_ask in MCP tools/list and defaults self target on tools/call', async () => {
  const seen: WireCommandEnvelope[] = [];
  const record = async (wire: WireCommandEnvelope) => {
    seen.push(wire);
    return { commandId: wire.commandId, status: 'applied' as const, commitSequence: 1, result: {} };
  };
  const tools = createSessionTools(groups, new Map([['inbox.ask', record]]));
  const session = {
    role: editor, execution: host, sessionId: 'editor-session', occupancyGeneration: 1, ...business('a'),
    tree: { treeId: 'editor-tree', launchId: 'launch', treeGeneration: 1 }, tokenDigest: 'digest',
  } as SessionToken;

  let id = 0;
  async function rpc(method: string, params: unknown) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params });
    const http = 'POST /mcp HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
    const response = await sessionHttpReply(tools, { bytesBase64: Buffer.from(http).toString('base64'), commandId: 'call-' + id }, () => session);
    return JSON.parse(Buffer.from(response, 'base64').toString().split('\r\n\r\n')[1]!).result;
  }

  type ListedTool = { name: string; description: string; inputSchema: { required?: string[] } };
  const listed = (await rpc('tools/list', {})).tools as ListedTool[];
  const askTool = listed.find(tool => tool.name === 'inbox_ask');
  expect(askTool).toBeDefined();
  expect(askTool!.description).toContain('唯一提问方式');
  expect(askTool!.description).toContain('target 可不填');
  expect(askTool!.description).toContain('recipient');
  expect(askTool!.description).toContain('options');
  expect(askTool!.description).toContain('inbox.reply');
  expect(askTool!.inputSchema.required).not.toContain('target');

  const owner = { ...world, kind: 'owner', subjectId: 'owner' };
  const minimal = await rpc('tools/call', {
    name: 'inbox_ask',
    arguments: {
      params: {
        itemId: 'q-min',
        messageId: 'm-min',
        conversationId: 'owner/' + editor.roleId,
        body: '继续哪一步？',
        recipient: owner,
      },
    },
  });
  expect(minimal.isError).toBe(false);

  const withOptions = await rpc('tools/call', {
    name: 'inbox_ask',
    arguments: {
      params: {
        itemId: 'q-agent',
        messageId: 'm-agent',
        conversationId: 'owner/' + editor.roleId,
        body: '派活岗位还没连 Agent，选哪一个？',
        recipient: owner,
        options: ['Claude', 'Codex'],
        requestKind: 'decision',
      },
    },
  });
  expect(withOptions.isError).toBe(false);
  expect(seen).toHaveLength(2);
  expect(seen[0]).toMatchObject({ method: 'inbox.ask', target: editor });
  expect(seen[1]).toMatchObject({
    method: 'inbox.ask',
    target: editor,
    params: { options: ['Claude', 'Codex'], requestKind: 'decision', recipient: owner },
  });
});
