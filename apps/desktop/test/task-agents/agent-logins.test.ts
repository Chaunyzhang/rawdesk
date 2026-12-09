import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { once: vi.fn(), getPath: vi.fn() }, nativeImage: {} }));
const { agentLogins, loginScript } = await import('../../src/main/agents.js');

const run = promisify(execFile);
const dirs: string[] = [];
const scratch = async () => {
  const dir = await mkdtemp(join(tmpdir(), "rd agents '"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

it('lists the agents the engine found, with what the last scan read', async () => {
  const root = await scratch();
  const registration = { execution: { deviceId: 'd', instanceId: 'i' }, driverId: 'claude', configRef: 'local-agent-1', authMode: 'subscription' };
  await writeFile(join(root, 'execution.json'), JSON.stringify({
    accounts: { 'local-agent-1': { driverId: 'claude', authMode: 'subscription', discovered: true }, manual: { driverId: 'codex', authMode: 'apiKey' } },
    localAgents: [
      { name: 'Claude Code', executable: '/bin/claude', configDir: '/home/.claude', state: 'loginRequired', registration },
      { name: 'Broken', executable: 42, registration },
    ],
  }));
  expect(await agentLogins(root)).toEqual([
    { driverId: 'claude', configRef: 'local-agent-1', authMode: 'subscription', state: 'loginRequired' },
    { driverId: 'codex', configRef: 'manual', authMode: 'apiKey' },
  ]);
});

it('still reads the Stage-1 profile', async () => {
  const root = await scratch();
  await writeFile(join(root, 'execution.json'), JSON.stringify({ executable: '/bin/claude', configDir: '/home/.rawdesk-claude' }));
  expect(await agentLogins(root)).toEqual([{ driverId: 'claude', configRef: '/home/.rawdesk-claude', authMode: 'subscription' }]);
});

it.skipIf(process.platform === 'win32')('runs the login with exactly the named environment and leaves its exit status', async () => {
  const dir = await scratch();
  const status = join(dir, 'status');
  const out = join(dir, "it's out");
  const script = join(dir, 'login.command');
  await writeFile(script, loginScript({
    executable: '/bin/sh',
    args: ['-c', `printf '%s|%s' "$QUOTED" "$HOME" > "$1"; exit 3`, 'login', out],
    cwd: dir,
    env: { QUOTED: "a 'b' $c", PATH: '/usr/bin:/bin' },
  }, status), { mode: 0o700 });
  await expect(run('/bin/sh', [script])).rejects.toMatchObject({ code: 3 });
  expect(await readFile(out, 'utf8')).toBe("a 'b' $c|");
  expect((await readFile(status, 'utf8')).trim()).toBe('3');
});
