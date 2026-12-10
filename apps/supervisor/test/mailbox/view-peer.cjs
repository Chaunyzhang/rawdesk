// Runs inside the SDK's disposable stream-json CLI. The command, edit and child
// process use the assigned cwd. File signals let the reader choose the two cuts.
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { existsSync, watch, writeFileSync } = require('node:fs');
const { join } = require('node:path');

function watchForFile(dir, name, onPresent) {
  const target = join(dir, name);
  let done = false;
  let watcher;
  const check = () => {
    if (done || !existsSync(target)) return;
    done = true;
    watcher?.close();
    onPresent();
  };
  watcher = watch(dir, check);
  check();
}

exports.start = function (msg, dir, hook, send) {
  const frame = data => send({ session_id: msg.session_id, uuid: randomUUID(), ...data });
  const assistant = content => frame({ type: 'assistant', parent_tool_use_id: null, user_message_uuid: msg.uuid,
    message: { id: randomUUID(), role: 'assistant', model: 'fixture-model', content } });
  const tool = (name, id, input) => ({ type: 'tool_use', id, name, input });
  const result = (id, content, raw) => frame({ type: 'user', parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }, tool_use_result: raw });
  const command = "printf 'first line\\nsecond line\\n'";
  assistant([{ type: 'text', text: 'I will verify the two lines.' }, tool('Bash', 'bash-view', { command })]);
  for (const elapsed of [1, 2]) frame({ type: 'tool_progress', tool_use_id: 'bash-view', tool_name: 'Bash',
    parent_tool_use_id: null, elapsed_time_seconds: elapsed });
  frame({ type: 'system', subtype: 'status', status: 'compacting' });
  const stdout = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
  result('bash-view', stdout, { stdout, stderr: '', interrupted: false });
  watchForFile(dir, 'continue-view', () => {
    const contents = 'written by the worker\n';
    assistant([tool('Write', 'write-view', { file_path: 'verified.txt', content: contents })]);
    writeFileSync('verified.txt', contents);
    result('write-view', 'File created', { type: 'create', filePath: 'verified.txt' });
    assistant([tool('Agent', 'agent-view', { description: 'Inspect result', prompt: 'Read verified.txt' })]);
    frame({ type: 'assistant', parent_tool_use_id: 'agent-view',
      message: { id: randomUUID(), model: 'fixture-model', content: [{ type: 'text', text: 'The file is present.' }] } });
    result('agent-view', 'Inspected verified.txt', { agentId: 'fixture-subagent' });
    const child = spawn(process.execPath, ['-e',
      "const fs=require('node:fs'),path=require('node:path'),p=process.argv[1];" +
      "let done=false,w;const finish=()=>{if(done||!fs.existsSync(p))return;done=true;w?.close();fs.writeFileSync('background.done','done');};" +
      "w=fs.watch(path.dirname(p),finish);finish();",
      join(dir, 'finish-background')], { stdio: 'ignore' });
    frame({ type: 'system', subtype: 'task_started', task_id: 'bg-view', task_type: 'local_bash',
      description: 'wait for release', is_backgrounded: true });
    child.once('exit', () => frame({ type: 'system', subtype: 'task_notification', task_id: 'bg-view',
      status: 'completed', output_file: 'background.done', summary: 'child exited' }));
    assistant([{ type: 'text', text: 'The file is ready for review.' }, tool('Read', 'review-view', { file_path: 'verified.txt' })]);
    send({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'hook_callback',
      callback_id: hook, tool_use_id: 'review-view', input: { session_id: msg.session_id, tool_use_id: 'review-view',
        hook_event_name: 'PreToolUse', cwd: process.cwd(), transcript_path: '', permission_mode: 'default',
        tool_name: 'Read', tool_input: { file_path: 'verified.txt' } } } });
  });
};
