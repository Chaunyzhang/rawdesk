// Deterministic stream-json vendor used by the real Claude SDK in the paired offices.
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const send = value => process.stdout.write(JSON.stringify(value) + '\n');

createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {
      commands: [], agents: [], models: [], skills: [], account: {}, output_style: 'default', available_output_styles: ['default'],
    } } });
    return;
  }
  if (msg.type !== 'user') return;
  const instruction = JSON.parse(msg.message.content);
  let result;
  try {
    if (instruction.document !== undefined) {
      const cwd = join(process.cwd(), 'worker-copy'), file = '验收记录.md';
      writeFileSync(join(cwd, file), instruction.document, { flag: 'wx' });
      execFileSync('git', ['add', file], { cwd });
      execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=local@example.invalid', 'commit', '-qm', 'accept'], { cwd });
      result = { digest: createHash('sha256').update(readFileSync(join(cwd, file))).digest('hex'),
        commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim() };
    } else {
      result = JSON.parse(execFileSync(process.execPath, [process.env.RAWDESK_FIXTURE_CLI, ...instruction.args],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }));
    }
  } catch (error) { result = { fixtureError: error.stderr?.toString() || error.message }; }
  send({ type: 'result', subtype: 'success', uuid: msg.uuid, session_id: msg.session_id, user_message_uuid: msg.uuid,
    is_error: false, result: JSON.stringify(result), usage: {}, modelUsage: {}, permission_denials: [] });
});
