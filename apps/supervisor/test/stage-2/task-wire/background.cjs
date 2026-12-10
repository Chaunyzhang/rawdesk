let initialized = false;
// A local stream-json peer. Its shell child outlives the original Claude turn.
if (process.argv[2] === '--version') {
  process.stdout.write('1.0.0\n');
  process.exit(0);
}
if (process.argv[2] === 'auth') {
  process.stdout.write(JSON.stringify({ loggedIn: true, email: 'fixture@example.invalid' }) + '\n');
  process.exit(0);
}
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
let child, interrupt;
process.once('exit', () => child?.kill());
process.once('SIGTERM', () => process.exit());
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    if (msg.request.subtype === 'interrupt') {
      if (!msg.request_id || !interrupt) throw Error('No active Claude prompt to interrupt');
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { still_queued: [] } } });
      interrupt();
      interrupt = undefined;
      return;
    }
    const response = msg.request.subtype === 'initialize'
      ? { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: ['default'] }
      : msg.request.subtype === 'mcp_set_servers' ? { added: ['rawdesk'], removed: [], errors: {} } : {};
    return send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
  }
  if (msg.type !== 'user') return;
  const frame = (type, extra) => send({ type, uuid: randomUUID(), session_id: msg.session_id, ...extra });
  const finish = () => frame('result', { subtype: 'success', user_message_uuid: msg.uuid,
    is_error: false, result: 'round finished', usage: {}, modelUsage: {}, permission_denials: [] });
  if (!initialized) {
    frame('system', { subtype: 'init', model: 'fixture-model', tools: [], mcp_servers: [] });
    initialized = true;
  }
  send({ ...msg, isReplay: true });
  if (JSON.stringify(msg).includes('start-child') || JSON.stringify(msg).includes('finish-child')) {
    const starting = JSON.stringify(msg).includes('start-child');
    if (!starting) frame('assistant', { parent_tool_use_id: 'native-task-call', message: { id: 'child-msg', type: 'message',
      role: 'assistant', model: 'fixture-child-model', content: [{ type: 'text', text: 'late child result' }],
      usage: { input_tokens: 6, output_tokens: 2 } } });
    frame('system', { tool_use_id: 'native-task-call', task_id: 'native-child', task_type: 'local_agent', subagent_type: 'fixture-agent',
      subtype: starting ? 'task_started' : 'task_notification', ...(starting ? { description: 'child' } : { status: 'completed', summary: 'done' }) });
    return finish();
  }
  if (child || fs.existsSync('tool-done')) return finish();
  interrupt = () => {
    fs.writeFileSync('parent-interrupted', msg.uuid);
    frame('result', { subtype: 'error_during_execution', terminal_reason: 'aborted_tools',
      user_message_uuid: msg.uuid, num_turns: 1, is_error: true, errors: [], modelUsage: {} });
  };
  child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  fs.writeFileSync('tool-pid', String(child.pid));
  const task = { task_id: 'shell-1', task_type: 'local_bash' };
  frame('system', { ...task, subtype: 'task_started', description: 'background shell' });
  child.once('exit', () => {
    fs.writeFileSync('tool-done', '');
    frame('system', { ...task, subtype: 'task_notification', status: 'completed', summary: 'shell exited' });
  });
});
