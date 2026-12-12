import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { agyDataArguments, officialEnvironment, type AgentPermissionMode } from '@rawdesk/contracts/harness';
import { agyArguments, negotiate, sessionParameters } from '@rawdesk/driver-agy/capabilities';
import { nonEmptyString, object } from '@rawdesk/driver-agy/events';
import { agyModeTable, agyModelTable } from '@rawdesk/driver-agy/models';
import { claudePermissionModes, listClaudeModels } from '@rawdesk/driver-claude/models';
import { codexLaunchArgs, codexPermissionModes } from '@rawdesk/driver-codex/capabilities';
import { listCodexModels } from '@rawdesk/driver-codex/models';

type Config = { driverId: string; executable: string; configDir: string; timeoutMs?: number };

// On Windows taskkill /T stops wrapper descendants; on POSIX the direct child shares this process group.
function killVendorProcess(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && process.env.SystemRoot) {
    execFile(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, timeout: 1000 }, error => {
        if (error && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      });
  } else {
    child.kill('SIGKILL');
  }
}

export async function withJsonRpcStdio<T>(
  executable: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  label: string,
  run: (rpc: {
    send(frame: object): void;
    notification(method: string, loginId: string): Promise<Record<string, unknown>>;
    request(frame: { id: string | number; method: string; params?: unknown; jsonrpc?: '2.0' }): Promise<Record<string, unknown>>;
  }) => Promise<T>,
): Promise<T> {
  const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const frames = lines[Symbol.asyncIterator]();
  child.on('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  const timer = setTimeout(() => killVendorProcess(child), timeoutMs).unref();
  const send = (frame: object) => { child.stdin.write(JSON.stringify(frame) + '\n'); };
  async function notification(method: string, loginId: string) {
    for (;;) {
      const line = await frames.next();
      if (line.done) throw Error(`${label} closed`);
      if (!line.value.trim().startsWith('{')) continue;
      const reply = JSON.parse(line.value);
      if (reply.method === method && reply.params?.loginId === loginId) return reply.params;
    }
  }
  async function request(frame: { id: string | number; method: string; params?: unknown; jsonrpc?: '2.0' }) {
    send(frame);
    for (;;) {
      const line = await frames.next();
      if (line.done) throw Error(`${label} closed`);
      const trimmed = line.value.trim();
      // Matches live Codex (vendor-adapter.ts) and agy (acp.ts) stdio readers: ignore blank or non-JSON diagnostic lines.
      if (!trimmed.startsWith('{')) continue;
      const reply = JSON.parse(trimmed);
      if (reply.id !== frame.id) continue;
      const result = object(reply.result);
      if (!result || reply.error) throw Error(`${label} ${frame.method} failed`);
      return result;
    }
  }
  try {
    return await run({ send, request, notification });
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.destroy();
    // Return only after the vendor process has exited, so no vendor process outlives the probe.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      killVendorProcess(child);
      await exited;
    }
  }
}

// No thread is started. Only initialize and model/list are sent.
async function codexModels(config: Config, cwd: string, timeoutMs: number) {
  const env = await officialEnvironment('codex', config.configDir, cwd);
  return withJsonRpcStdio(config.executable, codexLaunchArgs, cwd, env, timeoutMs, 'Codex app-server', async rpc => {
    await rpc.request({ id: randomUUID(), method: 'initialize',
      params: { clientInfo: { name: 'rawdesk', version: '1' }, capabilities: { experimentalApi: true } } });
    rpc.send({ method: 'initialized' });
    return await listCodexModels((method, params) => rpc.request({ id: randomUUID(), method, params }).then(result => ({ result })));
  });
}

// agy only reports models and permission modes in session/new. Open a bare session with no prompt and reap immediately.
async function agyModels(config: Config, cwd: string, timeoutMs: number) {
  const env = await officialEnvironment('agy', config.configDir, cwd);
  const args = [...agyArguments, '--include-default-customizations=false', ...agyDataArguments(env, config.configDir)];
  let nextId = 0;
  return withJsonRpcStdio(config.executable, args, cwd, env, timeoutMs, 'agy', async rpc => {
    const init = await rpc.request({
      jsonrpc: '2.0',
      id: ++nextId,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'RawDesk', version: '1' } },
    });
    const handshake = negotiate(init);
    const opened = await rpc.request({
      jsonrpc: '2.0',
      id: ++nextId,
      method: 'session/new',
      params: sessionParameters({ cwd, mcpServers: [], rolePrompt: '', skillPaths: [] }, handshake),
    });
    if (!nonEmptyString(opened.sessionId)) throw Error('Missing ACP session id');
    const models = agyModelTable(opened.models, true);
    if (!models) throw Error('agy session/new returned no models');
    return { models, permissionModes: agyModeTable(opened.modes, true) };
  });
}

export async function queryInstalledModels(input: string) {
  const config: Config = JSON.parse(input);
  const timeoutMs = config.timeoutMs ?? 8000;
  const cwd = process.cwd();
  const observedAtMs = Date.now();
  let models;
  let permissionModes: AgentPermissionMode[] | undefined;
  if (config.driverId === 'claude') {
    models = await listClaudeModels({ executable: config.executable, cwd, timeoutMs,
      environment: await officialEnvironment('claude', config.configDir, cwd) });
    // Claude and Codex fix their permission modes in the driver; neither reports them.
    permissionModes = claudePermissionModes;
  } else if (config.driverId === 'codex') {
    models = await codexModels(config, cwd, timeoutMs);
    permissionModes = codexPermissionModes.map(({ sandbox: _sandbox, approvalPolicy: _approvalPolicy, ...mode }) => mode);
  } else if (config.driverId === 'agy') {
    ({ models, permissionModes } = await agyModels(config, cwd, timeoutMs));
  } else throw Error('This Agent has no model query');
  const method = config.driverId === 'claude' ? 'initialize' : config.driverId === 'codex' ? 'model/list' : 'session/new';
  process.stdout.write(JSON.stringify({ models, ...(permissionModes?.length && { permissionModes }), observedAtMs,
    sourceRef: config.driverId + '/' + method + '/' + randomUUID() }));
}
