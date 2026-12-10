// Stream-json peer for the real Claude SDK. Each observation is local to this disposable run.
const fs = require('node:fs');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');

const role = JSON.parse(process.env.RAWDESK_ROLE).roleId;
const dir = process.env.CLAUDE_CONFIG_DIR;
const observe = data => fs.appendFileSync(join(dir, role + '.ndjson'), JSON.stringify({
  pid: process.pid, proxy: process.ppid, cwd: process.cwd(), ...data,
}) + '\n', { mode: 0o600 });
const send = body => process.stdout.write(JSON.stringify(body) + '\n');
function whenExists(filePath, onReady) {
  if (fs.existsSync(filePath)) { onReady(); return; }
  let done = false;
  const check = () => {
    if (done || !fs.existsSync(filePath)) return;
    done = true;
    watcher.close();
    onReady();
  };
  const watcher = fs.watch(dir, { persistent: false }, check);
  check();
}

let preToolHook, ranView = false;
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    let response = {};
    if (msg.request.subtype === 'initialize') {
      preToolHook = msg.request.hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];
      response = { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: ['default'] };
    } else if (msg.request.subtype === 'mcp_set_servers') {
      if (fs.existsSync(join(dir, 'reject-' + role))) {
        const child = spawn(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'], { stdio: 'ignore' });
        observe({ rejected: true, child: child.pid });
        whenExists(join(dir, 'allow-reject'), () => {
          send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id,
            response: { added: [], removed: [], errors: { rawdesk: 'fixture startup rejection' } } } });
        });
        return;
      } else {
        // This URL is the test instance's proxy listener, scoped to the live round.
        observe({ url: msg.request.servers.rawdesk.url });
        response = { added: ['rawdesk'], removed: [], errors: {} };
      }
    }
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
  } else if (msg.type === 'control_response' && msg.response.request_id === 'merge-proof') {
    fs.writeFileSync(join(dir, 'merge-reply'), JSON.stringify(msg.response));
  } else if (msg.type === 'user') {
    if (typeof msg.message.content === 'string' && msg.message.content.startsWith('以下为轮中来信。')) {
      send({ ...msg, isReplay: true });
      send({ type: 'result', subtype: 'success', uuid: randomUUID(), session_id: msg.session_id, user_message_uuid: msg.uuid,
        is_error: false, result: 'Message received.', usage: {}, modelUsage: {}, permission_denials: [] });
      return;
    }
    observe({ prompt: msg.uuid });
    send({ type: 'system', subtype: 'init', uuid: randomUUID(), session_id: msg.session_id,
      model: 'fixture-model', tools: [], mcp_servers: [] });
    send({ ...msg, isReplay: true });
    if (fs.existsSync(join(dir, 'merge-' + role))) {
      send({ type: 'control_request', request_id: 'merge-proof', request: { subtype: 'hook_callback', callback_id: preToolHook,
        tool_use_id: 'merge-call', input: { hook_event_name: 'PreToolUse', session_id: msg.session_id, cwd: process.cwd(),
          transcript_path: '', permission_mode: 'default', tool_name: 'Bash', tool_use_id: 'merge-call',
          tool_input: { command: 'gh pr merge 22 --repo studio/app --squash' } } } });
    }
    if (!ranView && fs.existsSync(join(dir, 'view-' + role))) {
      ranView = true;
      require('./view-peer.cjs').start(msg, dir, preToolHook, send);
    }
    if (process.cwd().endsWith('/worker-tree')) {
      send({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'can_use_tool', tool_name: 'Read',
        input: { file_path: 'README.md' }, tool_use_id: randomUUID() } });
    }
    whenExists(join(dir, 'finish-' + msg.uuid), () => {
      send({ type: 'result', subtype: 'success', uuid: randomUUID(), session_id: msg.session_id,
        user_message_uuid: msg.uuid, is_error: false, result: role + ' completed in ' + process.cwd(),
        usage: {}, modelUsage: {}, permission_denials: [] });
    });
  }
});
