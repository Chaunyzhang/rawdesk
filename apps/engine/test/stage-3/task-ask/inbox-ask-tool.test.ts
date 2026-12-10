import { expect, it } from 'vitest';
import type { SessionToken } from '@rawdesk/contracts/work';
import { createSessionTools, sessionHttpReply } from '../../../src/mcp/server.js';
import { groups } from '../../../src/runtime/readers.js';
import { business, editor, host } from '../../stage-2/task-4/fixture.js';

it('exposes Chinese guidance for inbox_ask in MCP tools/list', async () => {
  const stub = async () => ({ commandId: 'stub', status: 'applied' as const, commitSequence: 1, result: {} });
  const tools = createSessionTools(groups, new Map([['inbox.ask', stub]]));
  const session = {
    role: editor, execution: host, sessionId: 'editor-session', occupancyGeneration: 1, ...business('a'),
    tree: { treeId: 'editor-tree', launchId: 'launch', treeGeneration: 1 }, tokenDigest: 'digest',
  } as SessionToken;

  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const http = 'POST /mcp HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
  const response = await sessionHttpReply(tools, { bytesBase64: Buffer.from(http).toString('base64'), commandId: 'call-1' }, () => session);
  const result = JSON.parse(Buffer.from(response, 'base64').toString().split('\r\n\r\n')[1]!).result;

  type ListedTool = { name: string; description: string; inputSchema: { required?: string[] } };
  const askTool = (result.tools as ListedTool[]).find(tool => tool.name === 'inbox_ask');
  expect(askTool).toBeDefined();
  expect(askTool!.description).toContain('唯一提问方式');
  expect(askTool!.description).toContain('target 可不填');
  expect(askTool!.description).toContain('recipient');
  expect(askTool!.description).toContain('字符串数组，每项不能为空');
  expect(askTool!.description).toContain('inbox.reply');
  expect(askTool!.inputSchema.required).not.toContain('target');
});
