// A Claude stream-json peer for I27. Its first round starts a background subagent and ends. After the gate file
// child-done, the subagent ends and the CLI starts a turn of its own, with frames that carry no input ID.
// In mode "interrupt" that turn runs until the CLI receives an interrupt. In mode "sequence" the first round starts
// a second subagent too; after the gate child-2-done it ends and the CLI starts a second turn of its own.
// In mode "approval" the subagent is a foreground one: it asks to Write w-1 and waits on that PreToolUse; after the gate
// background the CLI moves it to the background and the round ends. The subagent then writes, reads (r-1) and writes again
// (w-2), each only after its hook allows it, and ends; the CLI's own turn follows.
// Every later input gets the reply 回信.
const { randomUUID } = require('node:crypto');
const { appendFileSync, existsSync, readFileSync, unwatchFile, watchFile, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const root = join(__dirname, '..');
if (process.argv.slice(2).join(' ') === 'auth status --json') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' })); return; }
if (process.argv[2] === '--version') { console.log('2.1.0'); return; }
const send = body => process.stdout.write(JSON.stringify(body) + '\n');
let session, initialized = false, interrupt, started = false, hook;
const answers = new Map();
const mode = () => existsSync(join(root, 'i27-mode')) ? readFileSync(join(root, 'i27-mode'), 'utf8') : 'adopt';
function gate(name) {
  const path = join(root, name);
  return new Promise(resolve => {
    const check = () => { if (existsSync(path)) { unwatchFile(path, check); resolve(); } };
    watchFile(path, { interval: 5 }, check);
    check();
  });
}
const frame = (type, extra) => send({ type, uuid: randomUUID(), session_id: session, parent_tool_use_id: null, ...extra });
const text = (body, numbered) => frame('assistant', { ...numbered, message: { id: randomUUID(), type: 'message', role: 'assistant',
  model: 'fixture-model', content: [{ type: 'text', text: body }], usage: { input_tokens: 2, output_tokens: 1 } } });
// The subagent's tool call: it runs only once its PreToolUse hook allows it, as the CLI does.
async function childTool(id, name, input) {
  frame('assistant', { parent_tool_use_id: 'agent-call', message: { id: 'm-' + id, type: 'message', role: 'assistant', model: 'fixture-model',
    content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 2, output_tokens: 1 } } });
  const answer = new Promise(resolve => answers.set('hook-' + id, resolve));
  send({ type: 'control_request', request_id: 'hook-' + id, request: { subtype: 'hook_callback', callback_id: hook, tool_use_id: id,
    input: { hook_event_name: 'PreToolUse', tool_use_id: id, session_id: session, cwd: process.cwd(), transcript_path: '',
      permission_mode: 'default', tool_name: name, tool_input: input } } });
  const output = (await answer)?.hookSpecificOutput;
  const decision = output?.permissionDecision ?? 'none';
  appendFileSync(join(root, 'hook-answers'), JSON.stringify({ id, decision }) + '\n');
  // A hook with no decision leaves the CLI's own permission check. Read needs none; any other tool would ask can_use_tool,
  // which this peer does not model.
  if (decision !== 'allow' && !(decision === 'none' && name === 'Read')) throw Error('Tool ' + id + ' was not allowed: ' + decision);
  if (name === 'Write') writeFileSync(join(root, 'wrote-' + id), (output.updatedInput ?? input).content);
  frame('user', { parent_tool_use_id: 'agent-call', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
}
async function approvalChild() {
  await gate('background');
  frame('system', { subtype: 'task_updated', task_id: 'bg-1', patch: { is_backgrounded: true } });
  text('收到');
  frame('result', { user_message_uuid: started, subtype: 'success', is_error: false, result: '收到', num_turns: 1,
    usage: { input_tokens: 2, output_tokens: 1 }, modelUsage: {}, permission_denials: [] });
  await write1;
  await childTool('r-1', 'Read', { file_path: join(root, 'wrote-w-1') });
  await childTool('w-2', 'Write', { file_path: join(root, 'w-2'), content: 'two' });
  writeFileSync(join(root, 'child-done'), '');
  await ownTurn();
}
let write1;
async function ownTurn() {
  await gate('child-done');
  frame('system', { subtype: 'task_notification', task_id: 'bg-1', tool_use_id: 'agent-call', status: 'completed', summary: 'done' });
  // The CLI's own turn: no frame names an input.
  text('总结');
  writeFileSync(join(root, 'own-turn-spoke'), '');
  if (mode() === 'interrupt') {
    await new Promise(resolve => { interrupt = resolve; });
    frame('result', { subtype: 'error_during_execution', terminal_reason: 'aborted_streaming', num_turns: 1, is_error: true,
      errors: [], usage: {}, modelUsage: {}, permission_denials: [] });
    writeFileSync(join(root, 'own-turn-interrupted'), '');
    return;
  }
  frame('result', { subtype: 'success', is_error: false, result: '总结', num_turns: 1, usage: { input_tokens: 2, output_tokens: 1 },
    modelUsage: {}, permission_denials: [] });
  if (mode() !== 'sequence') return;
  await gate('child-2-done');
  frame('system', { subtype: 'task_notification', task_id: 'bg-2', tool_use_id: 'agent-call-2', status: 'completed', summary: 'done' });
  text('总结二');
  frame('result', { subtype: 'success', is_error: false, result: '总结二', num_turns: 1, usage: { input_tokens: 2, output_tokens: 1 },
    modelUsage: {}, permission_denials: [] });
}
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    const { subtype } = msg.request;
    if (subtype === 'initialize') hook = msg.request.hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];
    const response = subtype === 'initialize'
      ? { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: ['default'] }
      : subtype === 'mcp_set_servers' ? { added: ['rawdesk'], removed: [], errors: {} } : subtype === 'interrupt' ? { still_queued: [] } : {};
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
    if (subtype === 'interrupt') { writeFileSync(join(root, 'interrupt-received'), ''); interrupt?.(); interrupt = undefined; }
    return;
  }
  if (msg.type === 'control_response') { answers.get(msg.response.request_id)?.(msg.response.response); return; }
  if (msg.type !== 'user') return;
  session = msg.session_id;
  if (!initialized) {
    frame('system', { subtype: 'init', model: 'fixture-model', tools: [], mcp_servers: [] });
    initialized = true;
  }
  send({ ...msg, isReplay: true });
  const numbered = { user_message_uuid: msg.uuid };
  if (started) {
    text('回信', numbered);
    frame('result', { ...numbered, subtype: 'success', is_error: false, result: '回信', num_turns: 1, usage: { input_tokens: 2, output_tokens: 1 },
      modelUsage: {}, permission_denials: [] });
    return;
  }
  // The first non-ping stream event and the first assistant frame name the input; later deltas do not.
  frame('stream_event', { ...numbered, event: { type: 'message_start', message: { id: 'm-' + msg.uuid } } });
  frame('stream_event', { event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '收到' } } });
  frame('assistant', { ...numbered, message: { id: 'm-' + msg.uuid, type: 'message', role: 'assistant', model: 'fixture-model',
    content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { prompt: 'work', ...mode() !== 'approval' && { run_in_background: true } } }],
    usage: { input_tokens: 2, output_tokens: 1 } } });
  frame('system', { subtype: 'task_started', task_id: 'bg-1', tool_use_id: 'agent-call', task_type: 'local_agent', description: 'work' });
  if (mode() === 'approval') {
    // A foreground subagent: its call waits on the owner while the round is still open.
    started = msg.uuid;
    write1 = childTool('w-1', 'Write', { file_path: join(root, 'w-1'), content: 'one' });
    void approvalChild();
    return;
  }
  if (mode() === 'sequence') {
    frame('assistant', { ...numbered, message: { id: 'm2-' + msg.uuid, type: 'message', role: 'assistant', model: 'fixture-model',
      content: [{ type: 'tool_use', id: 'agent-call-2', name: 'Agent', input: { prompt: 'more work', run_in_background: true } }],
      usage: { input_tokens: 2, output_tokens: 1 } } });
    frame('system', { subtype: 'task_started', task_id: 'bg-2', tool_use_id: 'agent-call-2', task_type: 'local_agent', description: 'more work' });
  }
  text('收到');
  frame('result', { ...numbered, subtype: 'success', is_error: false, result: '收到', num_turns: 1, usage: { input_tokens: 2, output_tokens: 1 },
    modelUsage: {}, permission_denials: [] });
  started = true;
  void ownTurn();
});
