// A Claude stream-json peer. Only the SDK's actual user input can produce a
// receipt. Each simulated Agent calls the MCP endpoint supplied to its own process.
const { createHash, randomUUID } = require('node:crypto');
const { appendFileSync, existsSync, readFileSync, renameSync, unwatchFile, watchFile, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');

if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
const role = JSON.parse(process.env.RAWDESK_ROLE).roleId;
const dir = process.env.CLAUDE_CONFIG_DIR;
const log = data => appendFileSync(join(dir, role + '.jsonl'), JSON.stringify(data) + '\n', { mode: 0o600 });
const send = data => process.stdout.write(JSON.stringify(data) + '\n');
let url;
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    let response = {};
    if (msg.request.subtype === 'initialize') response = { commands: [], agents: [], models: [], account: {},
      output_style: 'default', available_output_styles: ['default'] };
    if (msg.request.subtype === 'mcp_set_servers') {
      url = msg.request.servers.rawdesk.url;
      response = { added: ['rawdesk'], removed: [], errors: {} };
    }
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
  } else if (msg.type === 'user') {
    const file = join(dir, 'finish-' + msg.uuid);
    const instruction = join(dir, 'tool-' + msg.uuid);
    let previous;
    async function call() {
      if (!existsSync(instruction) || !url) return;
      const rpc = JSON.parse(readFileSync(instruction, 'utf8'));
      if (rpc.id === previous) return;
      if (!previous) send({ ...msg, isReplay: true });
      previous = rpc.id;
      const reply = join(dir, 'reply-' + rpc.id);
      let response;
      try {
        if (rpc.method === 'fixture/document') {
          const file = join(process.cwd(), '验收记录.md');
          if (rpc.params.body !== undefined) writeFileSync(file, rpc.params.body, { flag: 'wx' });
          const bytes = readFileSync(file);
          response = { status: 200, body: bytes.toString('utf8'), digest: createHash('sha256').update(bytes).digest('hex') };
        } else {
          const result = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' },
            body: JSON.stringify(rpc), signal: AbortSignal.timeout(5000) });
          response = { status: result.status, rpc: await result.json() };
        }
      } catch (error) { response = { error: String(error) }; }
      writeFileSync(reply + '.tmp', JSON.stringify(response), { mode: 0o600 });
      renameSync(reply + '.tmp', reply);
    }
    function finish() {
      if (!existsSync(file)) return;
      unwatchFile(file, finish);
      unwatchFile(instruction, call);
      send({ type: 'result', subtype: 'success', uuid: randomUUID(), session_id: msg.session_id, user_message_uuid: msg.uuid,
        is_error: false, result: '本轮处理完毕。', usage: {}, modelUsage: {}, permission_denials: [] });
    }
    watchFile(file, { interval: 20 }, finish);
    watchFile(instruction, { interval: 15 }, call);
    log({ id: msg.uuid, body: msg.message.content });
    send({ type: 'system', subtype: 'init', uuid: randomUUID(), session_id: msg.session_id,
      model: 'fixture-model', tools: [], mcp_servers: [] });
    finish();
  }
});
