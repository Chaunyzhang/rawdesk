// Stream-json peer for the real SDK. Execute only the exact input released by its hook.
const { appendFileSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n');
if (process.argv[2] === 'auth') {
  emit({ loggedIn: true, email: 'fixture@example.invalid' });
} else {
  let hook, prompt;
  const scenario = readFileSync(join(process.env.CLAUDE_CONFIG_DIR, 'scenario'), 'utf8');
  const write = scenario === 'bind denied';
  const merge = scenario.startsWith('pr ');
  const tool = merge ? 'gh' : 'git';
  const args = merge ? ['pr', 'merge', '22', '--repo', 'studio/app', '--squash'] : ['commit', '--allow-empty', '-m', 'approved'];
  const command = [tool, ...args].join(' ');
  createInterface({ input: process.stdin }).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.type === 'control_request') {
      const init = msg.request.subtype === 'initialize';
      if (init) hook = msg.request.hooks.PreToolUse[0].hookCallbackIds[0];
      emit({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id,
        response: init ? { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: ['default'] }
          : { added: ['rawdesk'], removed: [], errors: {} } } });
    } else if (msg.type === 'user') {
      prompt = msg;
      emit({ type: 'system', subtype: 'init', uuid: randomUUID(), session_id: msg.session_id, model: 'fixture-model', tools: [], mcp_servers: [] });
      emit({ ...msg, isReplay: true });
      emit({ type: 'control_request', request_id: 'ask-commit', request: { subtype: 'hook_callback', callback_id: hook,
        tool_use_id: 'commit', input: { hook_event_name: 'PreToolUse', tool_use_id: 'commit', session_id: msg.session_id,
          cwd: process.cwd(), transcript_path: '', permission_mode: 'default', tool_name: write ? 'Write' : 'Bash', tool_input: write ? { file_path: 'count', content: 'effect' } : { command } } } });
    } else if (msg.type === 'control_response' && msg.response.request_id === 'ask-commit') {
      const output = msg.response.response?.hookSpecificOutput;
      let status;
      if (output?.permissionDecision === 'allow') {
        const match = /^RAWDESK_TOOL_CALL=([a-f0-9]{32}) (.*)$/.exec(output.updatedInput?.command ?? '');
        if (!match || match[2] !== command) throw Error('Original command or wrapper binding missing');
        const windows = process.platform === 'win32';
        const run = spawnSync(windows ? 'cmd.exe' : tool, windows ? ['/d', '/c', tool + '.cmd', ...args] : args, { env: { ...process.env, RAWDESK_TOOL_CALL: match[1] } });
        status = run.status;
      }
      appendFileSync(join(process.env.CLAUDE_CONFIG_DIR, 'answer'), JSON.stringify({ status, decision: output?.permissionDecision,
        reason: output?.permissionDecisionReason, pid: process.pid }) + '\n');
      require('node:net').createConnection(readFileSync(join(process.env.CLAUDE_CONFIG_DIR, 'listener'), 'utf8')).end();
      emit({ type: 'result', subtype: 'success', uuid: randomUUID(), session_id: prompt.session_id, user_message_uuid: prompt.uuid,
        result: 'done', usage: {}, modelUsage: {}, permission_denials: [], is_error: false });
    }
  });
}
