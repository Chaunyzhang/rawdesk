import { describe, expect, it, vi } from 'vitest';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { targetDefaultKind } from '@rawdesk/device-transport/local';
import { catalog, commandIdArg, presentToolError, runToolCli, toolExitCode } from '../../src/tool.js';

const validCommandError = baseValidator('#/definitions/CommandError');

describe('scoped CLI exit codes, structured errors, and target defaults', () => {
  it('returns non-zero exit code only for failed or needsReconciliation receipts', () => {
    expect(toolExitCode({ status: 'applied', commandId: 'c1', commitSequence: 1, result: {} })).toBe(0);
    expect(toolExitCode({ status: 'received', commandId: 'c2' })).toBe(0);
    expect(toolExitCode({ events: [] })).toBe(0);
    expect(toolExitCode(null)).toBe(0);
    expect(toolExitCode({ status: 'failed', commandId: 'c3', error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'local', correlationId: 'c3' } })).toBe(1);
    expect(toolExitCode({ status: 'needsReconciliation', commandId: 'c4', error: { code: 'EFFECT_UNKNOWN', retry: 'sameCommand', location: 'local', correlationId: 'c4' } })).toBe(1);
  });

  it('normalizes parse, domain, and unexpected errors into CommandError JSON without stack frames', () => {
    const domain = {
      error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'params.changes.office', correlationId: 'cmd-1' },
      hint: '给节点设工作目录请用 changes.roots。',
    };
    expect(presentToolError(domain)).toEqual(domain);
    expect(validCommandError(presentToolError(domain).error)).toBe(true);

    const parseErr = Object.assign(new TypeError("Unknown option '--bogus'"), { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' });
    const parsedOut = presentToolError(parseErr, 'cmd-parse');
    expect(parsedOut).toEqual({
      error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'local', correlationId: 'cmd-parse' },
    });
    expect(JSON.stringify(parsedOut)).not.toContain('TypeError');
    expect(validCommandError(parsedOut.error)).toBe(true);

    const syntaxOut = presentToolError(new SyntaxError('Unexpected token'), 'cmd-syntax');
    expect(syntaxOut.error).toMatchObject({ code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'local', correlationId: 'cmd-syntax' });

    const unexpected = presentToolError(Object.assign(new Error('socket hung up'), { hint: 'internal hint' }));
    expect(unexpected.error).toMatchObject({ code: 'EFFECT_UNKNOWN', retry: 'sameCommand', location: 'local' });
    expect(validCommandError(unexpected.error)).toBe(true);
    expect(unexpected).not.toHaveProperty('hint');
    expect(JSON.stringify(unexpected)).not.toContain('socket hung up');
    expect(JSON.stringify(unexpected)).not.toContain('internal hint');

    const parseWithHint = presentToolError(Object.assign(new TypeError('Unknown flag'), {
      code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION',
      hint: 'internal parse hint',
    }), 'req-parse');
    expect(parseWithHint).toEqual({
      error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'local', correlationId: 'req-parse' },
    });
    expect(commandIdArg(['activity', 'query', '--command-id', 'req-9'])).toBe('req-9');
  });

  it('defaults omitted --target strictly for session operations that MCP defaults', async () => {
    const local = { deviceId: 'dev-1', instanceId: 'inst-1' };
    const role = { ...local, worldId: 'w-1', roleId: 'pm' };
    const env = { RAWDESK_SESSION_TOKEN: 'secret-tok', RAWDESK_ROLE: JSON.stringify(role) };
    const sent: WireCommandEnvelope[] = [];
    const connect = vi.fn(async () => ({
      instance: local,
      call: async (cmd: WireCommandEnvelope) => {
        sent.push(cmd);
        return { ok: true };
      },
    }));
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    try {
      const worldCalls: string[][] = [
        ['activity', 'query'],
        ['organization', 'create', '--params', JSON.stringify({ kind: 'node', id: 'n1', displayName: 'N1', executionScope: { scope: 'node', worldId: 'w-1', scopeId: 'n1' } }), '--expected-version', '0'],
        ['organization', 'list-workers'],
      ];
      for (const args of worldCalls) {
        await runToolCli(connect, [...args, '--instance', local.instanceId], env);
        expect(sent.at(-1)?.target).toEqual({ deviceId: local.deviceId, instanceId: local.instanceId, worldId: role.worldId });
      }

      const selfRoleCalls: string[][] = [
        ['assignments', 'list'],
        ['assignments', 'delegate', '--params', JSON.stringify({ task: 'check', prompt: 'run' })],
        ['wakeups', 'status'],
        ['inbox', 'ask', '--params', JSON.stringify({ itemId: 'i1', messageId: 'm1', conversationId: 'owner/pm', body: 'hi', recipient: { ...local, worldId: role.worldId, kind: 'owner', subjectId: 'owner' } })],
        ['inbox', 'request-material', '--params', JSON.stringify({ itemId: 'i2', messageId: 'm2', body: 'need' })],
        ['artifacts', 'register', '--params', JSON.stringify({ artifactId: 'a1' })],
      ];
      for (const args of selfRoleCalls) {
        await runToolCli(connect, [...args, '--instance', local.instanceId], env);
        expect(sent.at(-1)?.target).toEqual(role);
      }

      const instanceCalls: string[][] = [
        ['organization', 'read'],
        ['occupancy', 'capacity'],
        ['runtime', 'status'],
        ['tools', 'list'],
      ];
      for (const args of instanceCalls) {
        await runToolCli(connect, [...args, '--instance', local.instanceId], env);
        expect(sent.at(-1)?.target).toEqual(local);
      }

      await runToolCli(connect, ['tools', 'call', '--instance', local.instanceId, '--params', JSON.stringify({ name: 'demo', input: {} })], env);
      expect(sent.at(-1)?.target).toEqual({ deviceId: local.deviceId, instanceId: local.instanceId, worldId: role.worldId });
      await runToolCli(connect, ['tools', 'call', '--instance', local.instanceId, '--params', JSON.stringify({ name: 'demo', input: {} })],
        { RAWDESK_SESSION_TOKEN: 'secret-tok', RAWDESK_ROLE: JSON.stringify(local) });
      expect(sent.at(-1)?.target).toEqual(local);

      await runToolCli(connect, ['assignments', 'read', '--instance', local.instanceId, '--params', JSON.stringify({ assignmentId: 'a1' })], env);
      expect(sent.at(-1)?.target).toEqual({ ...local, worldId: role.worldId });
      const callsBefore = connect.mock.calls.length;
      const explicitTargetRequired: string[][] = [
        ['conversation', 'read', '--params', JSON.stringify({ conversationId: 'owner/pm' })],
        ['conversation', 'delivery-status', '--params', JSON.stringify({ conversationId: 'owner/pm' })],
        ['occupancy', 'status'],
        ['occupancy', 'close'],
        ['devices', 'status'],
        ['workspaces', 'list'],
        ['workspaces', 'read', '--params', JSON.stringify({ location: { holder: local, rootId: 'r1', relativePath: '.' } })],
      ];
      for (const args of explicitTargetRequired) {
        await expect(runToolCli(connect, [...args, '--instance', local.instanceId], env))
          .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: '/target' } });
      }
      await expect(runToolCli(connect, ['assignments', 'list', '--instance', local.instanceId], { RAWDESK_SESSION_TOKEN: 'secret-tok' }))
        .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: '/target' } });
      await expect(runToolCli(connect, ['assignments', 'list', '--instance', local.instanceId],
        { RAWDESK_SESSION_TOKEN: 'secret-tok', RAWDESK_ROLE: JSON.stringify({ ...local, worldId: 'w-1' }) }))
        .rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
      expect(connect).toHaveBeenCalledTimes(callsBefore);

      // The default is the local world; qualified peer callers may still specify a role.
      expect(targetDefaultKind('assignments.read', catalog['assignments.read'].target)).toBe('world');
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });
});

it('discovers role commands and plugins through authenticated CLI without loading other schemas in output', async () => {
  const instance = { deviceId: 'dev-1', instanceId: 'inst-1' };
  const env = { RAWDESK_SESSION_TOKEN: 'tok', RAWDESK_INSTANCE_ID: instance.instanceId,
    RAWDESK_ROLE: JSON.stringify({ ...instance, worldId: 'w', roleId: 'raw' }) };
  const plugin = { name: 'create', pluginId: 'templates', mcpName: 'templates_create', description: 'create template',
    inputSchema: { type: 'object', properties: { templateId: { type: 'string' } }, required: ['templateId'] } };
  const call = vi.fn(async (_cmd: WireCommandEnvelope) => ({ tools: [plugin] }));
  const run = (...args: string[]) => runToolCli(async () => ({ instance, call }), ['tools', ...args], env);
  const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    expect(await run('list')).toMatchObject({ tools: [plugin], builtins: expect.arrayContaining(['organization_read', 'assignments_delegate', 'conversation_read']) });
    for (const [query, name] of [['组织', 'organization_read'], ['会话', 'conversation_read'], ['派单', 'assignments_delegate']] as const) {
      expect(await run('search', query)).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name })]) });
    }
    expect(await run('search', 'assignments_read artifacts_read assignments_read')).toMatchObject({
      totalMatches: 2, tools: [{ name: 'assignments_read' }, { name: 'artifacts_read' }],
    });
    const result = await run('search', 'assignments');
    expect(JSON.stringify(result)).not.toContain('inputSchema');
    expect(await run('describe', 'assignments_delegate')).toMatchObject({ command: 'rawdesk assignments delegate',
      defaultTarget: 'role', inputSchema: { properties: { params: { type: 'object' } } } });
    const template = await run('describe', 'templates_create') as { exampleArgs: string[] };
    expect(template).toMatchObject({ command: 'rawdesk tools call', inputSchema: plugin.inputSchema,
      params: { pluginId: 'templates', name: 'create', input: { templateId: '<templateId>' } } });
    const claim = await run('describe', 'assignments_claim') as { exampleArgs: string[] };
    const accept = await run('describe', 'assignments_put_todo') as { exampleArgs: string[] };
    const send = vi.fn(async (_cmd: WireCommandEnvelope) => ({}));
    for (const args of [template.exampleArgs, claim.exampleArgs, accept.exampleArgs]) {
      await runToolCli(async () => ({ instance, call: send }), args, env);
    }
    expect(send.mock.calls.map(([wire]) => wire)).toMatchObject([
      { method: 'tools.call', params: { pluginId: 'templates', name: 'create', input: { templateId: '<templateId>' } } },
      { method: 'assignments.claim', expectedVersion: 1, params: { assignmentId: '<assignmentId>' } },
      { method: 'assignments.putTodo', expectedVersion: 0, params: {
        assignmentId: '<assignmentId>', todoId: 'accept:<deliveryId>', status: 'accepted', acceptance: '<验收依据>',
      } },
    ]);
    expect(JSON.stringify(await run('describe', 'occupancy_select_agent'))).not.toContain('"permissionMode"');
    await expect(run('describe', 'missing')).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });
    for (const [cmd] of call.mock.calls) expect(cmd).toMatchObject({ method: 'tools.list', params: {}, target: instance });
  } finally { out.mockRestore(); err.mockRestore(); }
});
