import { spawn } from 'node:child_process';
import { launchCommand, launchEnvironment, resolveCommand } from './mcp-launch.js';

// Starts one of a role's local MCP servers for an Agent program: node mcp-launcher.js <own names> <command> [args...].
// The program may hand the server its whole environment, which holds RawDesk's session token, the account's credentials
// and the other servers' granted values. The server gets only the basic variables of this platform and its own,
// comma-separated.
const [own = '', command, ...args] = process.argv.slice(2);
if (!command) {
  process.stderr.write('mcp-launcher: no command\n');
  process.exit(2);
}
const env = launchEnvironment(process.env, own.split(',').filter(Boolean), process.platform);
const file = process.platform === 'win32' ? resolveCommand(command, { path: process.env.PATH, cwd: process.cwd() }) : undefined;
let start: ReturnType<typeof launchCommand>;
try { start = launchCommand(command, args, process.platform, process.env.ComSpec, file); }
catch (error) {
  process.stderr.write('mcp-launcher: ' + command + ': ' + (error as Error).message + '\n');
  process.exit(2);
}
// Node cannot replace itself with the server: the server shares the program's pipes, and the launcher passes on a stop
// and the server's exit.
const server = spawn(start.file, start.args, { env, stdio: 'inherit', windowsHide: true, windowsVerbatimArguments: start.verbatim });
const stops = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
for (const signal of stops) process.on(signal, () => server.kill(signal));
server.once('error', error => {
  process.stderr.write('mcp-launcher: ' + command + ': ' + error.message + '\n');
  process.exit(127);
});
server.once('exit', (code, signal) => {
  if (signal === null) process.exit(code ?? 1);
  for (const stop of stops) process.removeAllListeners(stop);
  process.kill(process.pid, signal);
});
