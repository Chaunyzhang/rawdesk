import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { officialEnvironment } from '@rawdesk/contracts/harness';
import { claudePermissionModes, listClaudeModels } from '@rawdesk/driver-claude/models';
import { codexLaunchArgs, codexPermissionModes } from '@rawdesk/driver-codex/capabilities';
import { listCodexModels } from '@rawdesk/driver-codex/models';

type Config = { driverId: string; executable: string; configDir: string; timeoutMs?: number };
const defaultTimeoutMs = 8000;

function resolveTimeoutMs(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : defaultTimeoutMs;
}

// No thread is started. Only initialize and model/list are sent.
async function codexModels(config: Config, cwd: string, timeoutMs: number) {
  const env = await officialEnvironment('codex', config.configDir, cwd);
  const child = spawn(config.executable, await codexLaunchArgs(config.configDir, []), { cwd, env, windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const frames = lines[Symbol.asyncIterator]();
  child.on('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs).unref();
  const send = (frame: object) => child.stdin.write(JSON.stringify(frame) + '\n');
  async function request(method: string, params: Record<string, unknown>) {
    const id = randomUUID();
    send({ id, method, params });
    for (;;) {
      const line = await frames.next();
      if (line.done) throw Error('Codex app-server closed');
      const frame = JSON.parse(line.value);
      if (frame.id !== id) continue;
      if (!frame.result || frame.error) throw Error('Codex ' + method + ' failed');
      return { result: frame.result as Record<string, unknown> };
    }
  }
  try {
    await request('initialize', { clientInfo: { name: 'rawdesk', version: '1' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    return await listCodexModels(request);
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.destroy();
    // Return only after the app-server has exited, so no vendor process outlives the probe.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }
}

export async function queryInstalledModels(input: string) {
  const config: Config = JSON.parse(input);
  const timeoutMs = resolveTimeoutMs(config.timeoutMs);
  const cwd = process.cwd();
  const observedAtMs = Date.now();
  let models;
  if (config.driverId === 'claude') {
    models = await listClaudeModels({ executable: config.executable, cwd, timeoutMs,
      environment: await officialEnvironment('claude', config.configDir, cwd) });
  } else if (config.driverId === 'codex') models = await codexModels(config, cwd, timeoutMs);
  else throw Error('This Agent has no model query');
  // Claude and Codex fix their permission modes in the driver; neither reports them.
  const permissionModes = config.driverId === 'claude' ? claudePermissionModes :
    codexPermissionModes.map(({ sandbox: _sandbox, ...mode }) => mode);
  const method = config.driverId === 'claude' ? 'initialize' : 'model/list';
  process.stdout.write(JSON.stringify({ models, permissionModes, observedAtMs, sourceRef: config.driverId + '/' + method + '/' + randomUUID() }));
}
