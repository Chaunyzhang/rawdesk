import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { platformLayout, type InstanceAddress, type WireCommandEnvelope, type WorldAddress } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { connectExecutorSession, listenLocal, localFailure, sandboxAccessDenied, socketDirectory, socketPath, type LocalEndpoint } from '@rawdesk/device-transport/local';

const execFileAsync = promisify(execFile);
const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../../..');
const cliEntry = join(repoRoot, 'apps/cli/target/src/main.js');
const validCommandError = baseValidator('#/definitions/CommandError');

const cleanups: Array<() => Promise<void> | void> = [];
function makeTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()!(); } catch { /* cleanup */ }
  }
});

function cliEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    HOME: home,
    XDG_DATA_HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: home,
    APPDATA: home,
    ...extra,
  };
  for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP'] as const) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function runCli(args: string[], home: string, extra: NodeJS.ProcessEnv = {}) {
  if (!existsSync(cliEntry)) throw new Error(`Missing built CLI entry ${cliEntry}. Run pnpm build first.`);
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliEntry, ...args], {
      cwd: repoRoot,
      env: cliEnv(home, extra),
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const failed = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

describe('CLI session --instance default and sandbox EPERM/EACCES errors', () => {
  it('defaults omitted --instance from RAWDESK_INSTANCE on local and executor hosts and rejects mismatch', async () => {
    const home = makeTmp('rd-cli-def-');
    const instance: InstanceAddress = { deviceId: 'dev-cli-def', instanceId: 'i-def' };
    const root = platformLayout().instanceRoot(home, instance.instanceId, home);
    const endpoint: LocalEndpoint = { instanceId: instance.instanceId, instanceRoot: root };
    const world: WorldAddress = { ...instance, worldId: 'w-def' };
    const role = { ...world, roleId: 'pm' };
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
    const socketDir = socketDirectory(endpoint);
    cleanups.push(() => rmSync(socketDir, { recursive: true, force: true }));

    const observed: Array<{ via: string; command: WireCommandEnvelope }> = [];
    const supervisor = await listenLocal(endpoint, 'supervisor', async function* (frame) {
      if (frame.kind === 'executorSession') {
        const inner = frame.request.params.command as WireCommandEnvelope;
        observed.push({ via: 'executor', command: inner });
        yield { messages: [{ messageId: 'm-exec', body: 'from-executor' }], total: 1 };
        return;
      }
      if (frame.kind === 'discover') {
        yield { ...instance, engineLaunchId: 'eng-def' };
      }
    });
    cleanups.push(() => supervisor.close());

    const engine = await listenLocal(endpoint, 'eng-def', async function* ({ request }) {
      const inner = request.params.command as WireCommandEnvelope;
      observed.push({ via: 'world', command: inner });
      if (inner.method === 'assignments.list') {
        yield { assignments: [] };
        return;
      }
      yield { messages: [{ messageId: 'm-world', body: 'from-world' }], total: 1 };
    });
    cleanups.push(() => engine.close());

    const baseSessionEnv: NodeJS.ProcessEnv = {
      RAWDESK_INSTANCE_ROOT: root,
      RAWDESK_SESSION_TOKEN: 'tok-default-1',
      RAWDESK_INSTANCE: instance.instanceId,
      RAWDESK_ROLE: JSON.stringify(role),
    };

    // 1. Omitted --instance on local world host defaults to RAWDESK_INSTANCE (with explicit --target and defaulted --target).
    const localRead = await runCli(
      ['conversation', 'read', '--target', JSON.stringify(role), '--params', JSON.stringify({ conversationId: 'owner/pm' })],
      home,
      baseSessionEnv,
    );
    expect(localRead.code, localRead.stderr).toBe(0);
    expect(JSON.parse(localRead.stdout)).toMatchObject({ messages: [{ messageId: 'm-world' }] });
    expect(observed[0]).toMatchObject({
      via: 'world',
      command: { method: 'conversation.read', target: role, params: { conversationId: 'owner/pm' } },
    });

    const defaultedBoth = await runCli(['assignments', 'list'], home, baseSessionEnv);
    expect(defaultedBoth.code, defaultedBoth.stderr).toBe(0);
    expect(observed[1]).toMatchObject({ via: 'world', command: { method: 'assignments.list', target: role } });

    // 2. Omitted --instance on an executor host still routes via executorSession.
    writeFileSync(join(root, 'instance-config.json'), JSON.stringify({ mode: 'executor', address: instance, kind: 'test' }));
    const execRead = await runCli(
      ['conversation', 'read', '--target', JSON.stringify(role), '--params', JSON.stringify({ conversationId: 'owner/pm' })],
      home,
      baseSessionEnv,
    );
    expect(execRead.code, execRead.stderr).toBe(0);
    expect(JSON.parse(execRead.stdout)).toMatchObject({ messages: [{ messageId: 'm-exec' }] });
    expect(observed[2]).toMatchObject({ via: 'executor', command: { method: 'conversation.read' } });

    // 3. Mismatched --instance vs RAWDESK_INSTANCE rejects with structured INSTANCE_MISMATCH.
    const mismatch = await runCli(
      ['conversation', 'read', '--instance', 'other-inst', '--command-id', 'mis-1', '--target', JSON.stringify(role), '--params', JSON.stringify({ conversationId: 'owner/pm' })],
      home,
      baseSessionEnv,
    );
    expect(mismatch.code).toBe(1);
    const mismatchErr = JSON.parse(mismatch.stderr) as { error: Record<string, unknown> };
    expect(validCommandError(mismatchErr.error)).toBe(true);
    expect(mismatchErr.error).toMatchObject({ code: 'INSTANCE_MISMATCH', correlationId: 'mis-1' });
  });

  it('turns sandbox EPERM/EACCES socket and instance-config failures into structured ACCESS_DENIED with MCP tools_call guidance', async () => {
    const codexPerm = sandboxAccessDenied(Object.assign(new Error('connect EPERM'), { code: 'EPERM' }), 'sb-1', { CODEX_SANDBOX: 'workspace-write' });
    expect(codexPerm).toBeDefined();
    expect(validCommandError(codexPerm!.error)).toBe(true);
    expect(codexPerm!.error).toMatchObject({ code: 'ACCESS_DENIED', retry: 'none', location: 'sandbox.EPERM', correlationId: 'sb-1' });
    expect(codexPerm!.hint).toContain('Codex 沙箱');
    expect(codexPerm!.hint).toContain('tools_call');

    const genericAcc = sandboxAccessDenied(Object.assign(new Error('connect EACCES'), { code: 'EACCES' }), 'sb-2', {});
    expect(genericAcc!.error).toMatchObject({ code: 'ACCESS_DENIED', location: 'sandbox.EACCES', correlationId: 'sb-2' });
    expect(genericAcc!.hint).toContain('tools_call');

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const home = makeTmp('rd-cli-eacces-');
      const instance: InstanceAddress = { deviceId: 'dev-eacces', instanceId: 'i-eacces' };
      const root = platformLayout().instanceRoot(home, instance.instanceId, home);
      const endpoint: LocalEndpoint = { instanceId: instance.instanceId, instanceRoot: root };
      const role = { ...instance, worldId: 'w-eacces', roleId: 'pm' };
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
      const supervisor = await listenLocal(endpoint, 'supervisor', async function* () {
        yield { ...instance, engineLaunchId: 'eng-unreachable' };
      });
      cleanups.push(() => supervisor.close());
      const supSock = socketPath(endpoint, 'supervisor');
      chmodSync(supSock, 0o000);
      cleanups.push(() => {
        try { chmodSync(supSock, 0o700); } catch { /* ignore */ }
        rmSync(socketDirectory(endpoint), { recursive: true, force: true });
      });

      const res = await runCli(
        ['assignments', 'list', '--command-id', 'eacces-1'],
        home,
        {
          RAWDESK_INSTANCE_ROOT: root,
          RAWDESK_SESSION_TOKEN: 'tok-sandbox',
          RAWDESK_INSTANCE: instance.instanceId,
          RAWDESK_ROLE: JSON.stringify(role),
          CODEX_SANDBOX: 'workspace-write',
        },
      );
      expect(res.code).toBe(1);
      expect(res.stdout).toBe('');
      const parsed = JSON.parse(res.stderr) as { error: Record<string, unknown>; hint?: string };
      expect(validCommandError(parsed.error)).toBe(true);
      expect(parsed.error).toMatchObject({ code: 'ACCESS_DENIED', location: 'sandbox.EACCES', correlationId: 'eacces-1' });
      expect(parsed.hint).toContain('tools_call');
      expect(parsed.hint).toContain('Codex 沙箱');

      // Also cover sandbox blocking instance-config.json before connectLocal starts (presentToolError + connectExecutorSession).
      const cfgPath = join(root, 'instance-config.json');
      writeFileSync(cfgPath, JSON.stringify({ mode: 'executor', address: instance, kind: 'test' }));
      chmodSync(cfgPath, 0o000);
      cleanups.push(() => { try { chmodSync(cfgPath, 0o600); } catch { /* ignore */ } });
      await expect(connectExecutorSession(endpoint, 'exec-eacces-1')).rejects.toMatchObject({
        error: { code: 'ACCESS_DENIED', location: 'sandbox.EACCES', correlationId: 'exec-eacces-1' },
      });
      const cfgBlocked = await runCli(
        ['assignments', 'list', '--command-id', 'cfg-eacces-1'],
        home,
        {
          RAWDESK_INSTANCE_ROOT: root,
          RAWDESK_SESSION_TOKEN: 'tok-sandbox',
          RAWDESK_INSTANCE: instance.instanceId,
          RAWDESK_ROLE: JSON.stringify(role),
          CODEX_SANDBOX: 'workspace-write',
        },
      );
      expect(cfgBlocked.code).toBe(1);
      const cfgErr = JSON.parse(cfgBlocked.stderr) as { error: Record<string, unknown>; hint?: string };
      expect(validCommandError(cfgErr.error)).toBe(true);
      expect(cfgErr.error).toMatchObject({ code: 'ACCESS_DENIED', location: 'sandbox.EACCES', correlationId: 'cfg-eacces-1' });
      expect(cfgErr.hint).toContain('tools_call');
      expect(cfgErr.hint).toContain('Codex 沙箱');
    }
  });
});
