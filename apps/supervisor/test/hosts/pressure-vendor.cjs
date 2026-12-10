const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const fsp = fs.promises;
const { createInterface } = require('node:readline');

async function produce(sessionId, signal) {
  const target = Number(await fsp.readFile('start-pressure', 'utf8')) || 2 ** 30;
  const padding = ' '.repeat(64 * 1024);
  for (let sent = 0; !signal.aborted && sent < target + 4 * 2 ** 20;) {
    const rows = [];
    while (rows.length < 16 && sent < target + 4 * 2 ** 20) {
      const row = JSON.stringify({ type: 'system', subtype: 'status', status: null, uuid: randomUUID(), session_id: sessionId }) + padding + '\n';
      rows.push(row);
      sent += Buffer.byteLength(row);
    }
    if (!process.stdout.write(rows.join(''))) await once(process.stdout, 'drain', { signal });
    if (!process.stderr.write('pressure stderr\n'.repeat(rows.length))) await once(process.stderr, 'drain', { signal });
  }
  if (!signal.aborted) {
    const tail = randomUUID();
    const last = JSON.stringify({ type: 'system', subtype: 'status', status: null, uuid: tail, session_id: sessionId });
    const writeLine = (stream, line) => new Promise((resolve, reject) => stream.write(line + '\n', e => e ? reject(e) : resolve()));
    await Promise.all([writeLine(process.stdout, last), writeLine(process.stderr, 'pressure ended ' + tail)]);
    await fsp.writeFile('pressure-ended.tmp', tail);
    await fsp.link('pressure-ended.tmp', 'pressure-ended');
    await fsp.unlink('pressure-ended.tmp');
  }
}

(async () => {
  process.on('SIGINT', () => {});
  if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
  let liveChild, parentSession, hook, producing;
  const recycleRounds = fs.existsSync('recycle-rounds');
  const cancel = new AbortController();
  const finishWaiters = new Map();
  let watcher;
  if (recycleRounds) {
    const checkWaiters = () => {
      for (const [marker, complete] of [...finishWaiters]) {
        if (!fs.existsSync(marker)) continue;
        finishWaiters.delete(marker);
        try { fs.unlinkSync(marker); } catch {}
        complete();
      }
    };
    watcher = fs.watch('.', { persistent: false }, checkWaiters);
  }
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      const message = JSON.parse(line);
      if (message.type === 'control_request') {
        if (message.request.subtype === 'interrupt') continue;
        if (message.request.subtype === 'stop_task') {
          const accepted = !!liveChild && message.request.task_id === liveChild;
          if (accepted) {
            process.stdout.write(JSON.stringify({ type: 'system', subtype: 'task_notification', uuid: randomUUID(),
              session_id: parentSession, task_id: liveChild, tool_use_id: 'original-child-call', status: 'stopped', summary: 'stopped' }) + '\n');
            liveChild = undefined;
            await fsp.writeFile('child-stopped', JSON.stringify({ pid: process.pid, ...message }));
          }
          process.stdout.write(JSON.stringify({ type: 'control_response', response: accepted
            ? { subtype: 'success', request_id: message.request_id, response: {} }
            : { subtype: 'error', request_id: message.request_id, error: 'No such live child' } }) + '\n');
          continue;
        }
        if (message.request.subtype === 'initialize') hook = message.request.hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];
        const response = message.request.subtype === 'initialize'
          ? { claude_code_version: '1.0.0', commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: ['default'] }
          : { added: ['rawdesk'], removed: [], errors: {} };
        process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } }) + '\n');
      } else if (message.type === 'control_response' && message.response.request_id === 'pressure-card') {
        await fsp.writeFile('pressure-decisions.tmp', JSON.stringify({ pid: process.pid, response: message.response }) + '\n', { flag: 'wx' });
        await fsp.link('pressure-decisions.tmp', 'pressure-decisions');
        await fsp.unlink('pressure-decisions.tmp');
      } else if (message.type === 'user') {
        if (!producing || recycleRounds) await fsp.writeFile('vendor-inputs', message.uuid);
        if (recycleRounds) {
          const prompt = message.uuid;
          const openingInputs = producing ? [] : JSON.parse(message.message.content).inputs;
          const emitResult = () => {
            if (openingInputs.some(input => input.body === 'pressure-hold')) {
              const frame = record => process.stdout.write(JSON.stringify({ uuid: randomUUID(), session_id: message.session_id, ...record }) + '\n');
              frame({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
              const child = { type: 'system', task_id: 'migrated-child', task_type: 'local_agent', subagent_type: 'fixture', tool_use_id: 'migrated-call' };
              frame({ ...child, subtype: 'task_started', description: 'child' });
              frame({ ...child, subtype: 'task_notification', status: 'completed', summary: 'done' });
            }
            process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', uuid: randomUUID(), user_message_uuid: prompt,
              result: 'completed', session_id: message.session_id, usage: {}, modelUsage: {}, permission_denials: [], is_error: false }) + '\n');
          };
          const marker = 'finish-' + prompt;
          if (fs.existsSync(marker)) {
            try { fs.unlinkSync(marker); } catch {}
            emitResult();
          } else {
            finishWaiters.set(marker, emitResult);
          }
        }
        if (producing) {
          process.stdout.write(JSON.stringify({ ...message, isReplay: true }) + '\n');
          continue;
        }
        process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', uuid: randomUUID(),
          session_id: message.session_id, claude_code_version: '1.0.0', model: 'pressure-fixture', tools: [], mcp_servers: [] }) + '\n');
        process.stdout.write(JSON.stringify({ ...message, isReplay: true }) + '\n');
        const body = JSON.parse(message.message.content);
        if (recycleRounds && body.inputs.some(item => item.body === 'pressure-hold')) {
          parentSession = message.session_id;
          liveChild = 'child-before-recycle';
          process.stdout.write(JSON.stringify({ type: 'system', subtype: 'task_started', uuid: randomUUID(), session_id: message.session_id,
            task_id: liveChild, task_type: 'local_agent', tool_use_id: 'original-child-call', description: 'child' }) + '\n');
        }
        if (hook && body.inputs.some(item => item.body === 'pressure-card')) {
          process.stdout.write(JSON.stringify({ type: 'control_request', request_id: 'pressure-card', request: { subtype: 'hook_callback',
            callback_id: hook, tool_use_id: 'original-call', input: { hook_event_name: 'PreToolUse', session_id: message.session_id,
              cwd: process.cwd(), transcript_path: '', permission_mode: 'default', tool_name: 'Bash', tool_use_id: 'original-call',
              tool_input: { command: 'publish' } } } }) + '\n');
        }
        if (fs.existsSync('start-pressure')) {
          producing ??= produce(message.session_id, cancel.signal).catch(e => { if (!cancel.signal.aborted) throw e; });
        } else {
          producing ??= Promise.resolve();
        }
      }
    }
  } finally {
    watcher?.close();
    cancel.abort();
    await producing;
  }
})().catch(() => process.exit(1));
