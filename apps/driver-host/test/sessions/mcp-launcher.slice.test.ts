import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { expect, it } from 'vitest';
// The built plan, so the launcher it names is the built one next to it.
const { roleMcpPlan } = await import(new URL('../../target/src/role-mcp.js', import.meta.url).href) as typeof import('../../src/role-mcp.js');

const run = promisify(execFile);

// The basic variables of this platform, as the MCP SDK passes them. Windows keeps its real ones: node needs SYSTEMROOT.
const windows = ['APPDATA', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'PATH', 'PROCESSOR_ARCHITECTURE', 'SYSTEMDRIVE', 'SYSTEMROOT',
  'TEMP', 'USERNAME', 'USERPROFILE', 'PROGRAMFILES'];
const basic: Record<string, string> = process.platform === 'win32'
  ? Object.fromEntries(windows.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]))
  : { HOME: '/test-home', LOGNAME: 'tester', PATH: '/test-bin', SHELL: '/bin/test-sh', TERM: 'test-term', USER: 'tester' };
// What a vendor CLI may hand every local server it starts: its whole environment, which holds RawDesk's session token,
// the account's credential and each chosen server's granted value (test values only).
const vendor = { ...basic, ...process.platform !== 'win32' && { SYSTEMROOT: 'test-other-platform' },
  RAWDESK_SESSION_TOKEN: 'test-session', CLAUDE_CODE_OAUTH_TOKEN: 'test-account', MCP_SECRET_A: 'test-notes', MCP_SECRET_B: 'test-billing' };

// The server as the vendor would start it from the plan: its own settings over the vendor's whole environment.
function planned(script: string) {
  const notes: ToolServer = { name: 'notes', transport: 'stdio', command: process.execPath, args: ['-e', script],
    env: [{ name: 'NOTES_TOKEN', credentialRef: 'cred-notes' }, { name: 'MODE', text: 'plain' }] };
  const plan = roleMcpPlan({ mcpServers: [notes] }, { environment: vendor, names: { 'cred-notes': 'MCP_SECRET_A' } },
    { path: '', cwd: process.cwd() });
  const [server] = plan.servers;
  if (server?.transport !== 'stdio') throw new Error('The plan left the server out');
  return { command: server.command, args: server.args, env: { ...vendor, ...server.env } };
}

it('starts a local server with only the basic variables of its platform and its own, never the session token or other credentials', async () => {
  const server = planned('process.stdout.write(JSON.stringify(process.env))');
  const { stdout } = await run(server.command, server.args, { env: server.env });
  // macOS puts this one into every process it starts.
  const { __CF_USER_TEXT_ENCODING: _, ...seen } = JSON.parse(stdout);
  expect(seen).toEqual({ ...basic, NOTES_TOKEN: 'test-notes', MODE: 'plain' });
});

// Windows has no stop signal a process can pass on: a kill ends the launcher at once.
it.skipIf(process.platform === 'win32')('passes a stop on to the server and ends with it, leaving no process behind', async () => {
  // Like an MCP server, it reads its input until the vendor closes it.
  const server = planned('process.stdout.write(String(process.pid)); process.stdin.resume()');
  const launcher = spawn(server.command, server.args, { env: server.env, stdio: ['pipe', 'pipe', 'inherit'] });
  let pid = 0;
  try {
    pid = Number((await once(launcher.stdout, 'data'))[0]);
    launcher.kill('SIGTERM');
    const [code, signal] = await once(launcher, 'exit');
    expect([code, signal]).toEqual([null, 'SIGTERM']);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  } finally {
    for (const left of [launcher.pid, pid]) try { if (left) process.kill(left, 'SIGKILL'); } catch { /* already gone */ }
  }
});
