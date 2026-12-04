// A local stream-json peer. Its shell child outlives the original Claude turn.
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
let child;
process.once('exit', () => child?.kill());
process.once('SIGTERM', () => process.exit());
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    const response = msg.request.subtype === 'initialize'
      ? { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: ['default'] }
      : msg.request.subtype === 'mcp_set_servers' ? { added: ['rawdesk'], removed: [], errors: {} } : {};
    return send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
  }
  if (msg.type !== 'user') return;
  const frame = (type, extra) => send({ type, uuid: randomUUID(), session_id: msg.session_id, ...extra });
  const finish = () => frame('result', { subtype: 'success', user_message_uuid: msg.uuid,
    is_error: false, result: 'round finished', usage: {}, modelUsage: {}, permission_denials: [] });
  frame('system', { subtype: 'init', model: 'fixture-model', tools: [], mcp_servers: [] });
  send({ ...msg, isReplay: true });
  if (fs.existsSync('tool-done')) return finish();
  child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  fs.writeFileSync('tool-pid', String(child.pid));
  const task = { task_id: 'shell-1', task_type: 'local_bash' };
  frame('system', { ...task, subtype: 'task_started', description: 'background shell' });
  child.once('exit', () => {
    fs.writeFileSync('tool-done', '');
    frame('system', { ...task, subtype: 'task_notification', status: 'completed', summary: 'shell exited' });
  });
  const timer = setInterval(() => {
    if (!fs.existsSync('finish-parent')) return;
    clearInterval(timer);
    finish();
  }, 10);
});
