import { spawn } from 'node:child_process';

// Starts one of a role's local MCP servers for an Agent program: node mcp-launcher.js <own names> <command> [args...].
// The program may hand the server its whole environment, which holds RawDesk's session token, the account's credentials
// and the other servers' granted values. The server gets only the basic login variables and its own, comma-separated.
const basic = ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER'];
const [own = '', command, ...args] = process.argv.slice(2);
const env: Record<string, string> = {};
for (const name of [...basic, ...own.split(',').filter(Boolean)]) {
  const value = process.env[name];
  if (value !== undefined) env[name] = value;
}
if (!command) {
  process.stderr.write('mcp-launcher: no command\n');
  process.exit(2);
}
// Node cannot replace itself with the server: the server shares the program's pipes, and the launcher passes on a stop
// and the server's exit.
const server = spawn(command, args, { env, stdio: 'inherit', windowsHide: true });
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
