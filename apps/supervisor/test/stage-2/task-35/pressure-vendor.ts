#!/usr/bin/env node
// Stream-json peer for the disposable instance. Each tree has its own cwd.
// The guardian withholds archive ACKs, then creates start-pressure only in hot
// workspaces. Stdin stays readable while the producer waits for pipe capacity.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, link, readFile, writeFile, unlink } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

async function produce(sessionId: string, signal: AbortSignal) {
  while (!signal.aborted) {
    try { await access('start-pressure'); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await delay(100);
  }
  // Exceed the configured shared quota even with OS buffering. Once ACKs resume
  // both streams have a finite tail for the archive and host to drain.
  if (signal.aborted) return;
  const target = Number(await readFile('start-pressure', 'utf8')) || 2 ** 30;
  const padding = ' '.repeat(64 * 1024);
  for (let sent = 0; !signal.aborted && sent < target + 4 * 2 ** 20;) {
    // Write the same independently identified status records in pipe-sized
    // bursts. Stdin and its original approval callback stay live on drain.
    const rows: string[] = [];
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
    const writeLine = (stream: NodeJS.WriteStream, line: string) => new Promise<void>((resolve, reject) =>
      stream.write(line + '\n', error => error ? reject(error) : resolve()));
    await Promise.all([writeLine(process.stdout, last), writeLine(process.stderr, 'pressure ended ' + tail)]);
    await writeFile('pressure-ended.tmp', tail);
    await link('pressure-ended.tmp', 'pressure-ended');
    await unlink('pressure-ended.tmp');
  }
}

if (import.meta.main) {
  // The matrix measures the OS signal and the independently addressed vendor
  // callback. Keep the original CLI alive across the signal for replay.
  process.on('SIGINT', () => {});
  if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
  let liveChild: string | undefined, parentSession: string | undefined;
  let hook: string | undefined;
  let producing: Promise<void> | undefined;
  const recycleRounds = await access('recycle-rounds').then(() => true, () => false);
  const cancel = new AbortController();
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      const message = JSON.parse(line);
      if (message.type === 'control_request') {
        if (message.request.subtype === 'interrupt') continue; // Simulated vendor supplies no ACK or terminal.
        if (message.request.subtype === 'stop_task') {
          const accepted = !!liveChild && message.request.task_id === liveChild;
          if (accepted) {
            process.stdout.write(JSON.stringify({ type: 'system', subtype: 'task_notification', uuid: randomUUID(),
              session_id: parentSession, task_id: liveChild, tool_use_id: 'original-child-call', status: 'stopped', summary: 'stopped' }) + '\n');
            liveChild = undefined;
            await writeFile('child-stopped', JSON.stringify({ pid: process.pid, ...message }));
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
        process.stdout.write(JSON.stringify({ type: 'control_response', response: {
          subtype: 'success', request_id: message.request_id, response } }) + '\n');
      } else if (message.type === 'control_response' && message.response.request_id === 'pressure-card') {
        // The original hook has exactly one answer. Publish its complete evidence
        // at once and fail on a duplicate instead of replacing the first reply.
        await writeFile('pressure-decisions.tmp', JSON.stringify({ pid: process.pid, response: message.response }) + '\n', { flag: 'wx' });
        await link('pressure-decisions.tmp', 'pressure-decisions');
        await unlink('pressure-decisions.tmp');
      } else if (message.type === 'user') {
        if (!producing || recycleRounds) await writeFile('vendor-inputs', message.uuid);
        if (recycleRounds) {
          const prompt = message.uuid;
          const openingInputs = producing ? [] : JSON.parse(message.message.content).inputs;
          const timer = setInterval(async () => {
            if (!await unlink('finish-' + prompt).then(() => true, () => false)) return;
            clearInterval(timer);
            if (openingInputs.some((input: { body?: string }) => input.body === 'pressure-hold')) {
              const frame = (record: object) => process.stdout.write(JSON.stringify({ uuid: randomUUID(), session_id: message.session_id, ...record }) + '\n');
              frame({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
              const child = { type: 'system', task_id: 'migrated-child', task_type: 'local_agent', subagent_type: 'fixture', tool_use_id: 'migrated-call' };
              frame({ ...child, subtype: 'task_started', description: 'child' });
              frame({ ...child, subtype: 'task_notification', status: 'completed', summary: 'done' });
            }
            process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', uuid: randomUUID(), user_message_uuid: prompt,
              result: 'completed', session_id: message.session_id, usage: {}, modelUsage: {}, permission_denials: [], is_error: false }) + '\n');
          }, 50);
          timer.unref();
        }
        if (producing) {
          process.stdout.write(JSON.stringify({ ...message, isReplay: true }) + '\n');
          continue;
        }
        process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', uuid: randomUUID(),
          session_id: message.session_id, claude_code_version: '1.0.0', model: 'pressure-fixture', tools: [], mcp_servers: [] }) + '\n');
        process.stdout.write(JSON.stringify({ ...message, isReplay: true }) + '\n');
        const body = JSON.parse(message.message.content);
        if (recycleRounds && body.inputs.some((item: { body?: string }) => item.body === 'pressure-hold')) {
          parentSession = message.session_id;
          liveChild = 'child-before-recycle';
          process.stdout.write(JSON.stringify({ type: 'system', subtype: 'task_started', uuid: randomUUID(), session_id: message.session_id,
            task_id: liveChild, task_type: 'local_agent', tool_use_id: 'original-child-call', description: 'child' }) + '\n');
        }
        if (hook && body.inputs.some((item: { body?: string }) => item.body === 'pressure-card')) {
          process.stdout.write(JSON.stringify({ type: 'control_request', request_id: 'pressure-card', request: { subtype: 'hook_callback',
            callback_id: hook, tool_use_id: 'original-call', input: { hook_event_name: 'PreToolUse', session_id: message.session_id,
              cwd: process.cwd(), transcript_path: '', permission_mode: 'default', tool_name: 'Bash', tool_use_id: 'original-call',
              tool_input: { command: 'publish' } } } }) + '\n');
        }
        producing ??= produce(message.session_id, cancel.signal).catch(error => {
          if (!cancel.signal.aborted) throw error;
        });
      }
    }
  } finally {
    cancel.abort();
    await producing;
  }
}
