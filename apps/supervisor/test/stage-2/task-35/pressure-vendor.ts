#!/usr/bin/env node
// Stream-json peer for the disposable instance. Each tree has its own cwd.
// The guardian withholds archive ACKs, then creates start-pressure only in hot
// workspaces. Stdin stays readable while the producer waits for pipe capacity.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, appendFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

async function produce(sessionId: string, signal: AbortSignal) {
  while (!signal.aborted) {
    try { await access('start-pressure'); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await delay(100);
  }
  // Exceed the shared 1 GiB quota even with OS buffering. Once ACKs resume
  // both streams have a finite tail for the archive and host to drain.
  const padding = ' '.repeat(64 * 1024);
  for (let sent = 0; !signal.aborted && sent < 2 ** 30 + 4 * 2 ** 20;) {
    const row = JSON.stringify({ type: 'system', subtype: 'status', status: null, uuid: randomUUID(), session_id: sessionId }) + padding + '\n';
    if (!process.stdout.write(row)) await once(process.stdout, 'drain');
    if (!process.stderr.write('pressure stderr\n')) await once(process.stderr, 'drain');
    sent += Buffer.byteLength(row);
  }
}

if (import.meta.main) {
  // The matrix measures the OS signal and the independently addressed vendor
  // callback. Keep the original CLI alive across the signal for replay.
  process.on('SIGINT', () => {});
  let hook: string | undefined;
  let producing: Promise<void> | undefined;
  const cancel = new AbortController();
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      const message = JSON.parse(line);
      if (message.type === 'control_request') {
        if (message.request.subtype === 'interrupt') continue; // Simulated vendor supplies no ACK or terminal.
        if (message.request.subtype === 'initialize') hook = message.request.hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];
        const response = message.request.subtype === 'initialize'
          ? { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: ['default'] }
          : { added: ['rawdesk'], removed: [], errors: {} };
        process.stdout.write(JSON.stringify({ type: 'control_response', response: {
          subtype: 'success', request_id: message.request_id, response } }) + '\n');
      } else if (message.type === 'control_response' && message.response.request_id === 'pressure-card') {
        await appendFile('pressure-decisions', JSON.stringify({ pid: process.pid, response: message.response }) + '\n');
      } else if (message.type === 'user') {
        if (producing) {
          process.stdout.write(JSON.stringify({ ...message, isReplay: true }) + '\n');
          continue;
        }
        process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', uuid: randomUUID(),
          session_id: message.session_id, model: 'pressure-fixture', tools: [], mcp_servers: [] }) + '\n');
        process.stdout.write(JSON.stringify({ ...message, isReplay: true }) + '\n');
        await writeFile('vendor-inputs', message.uuid);
        const body = JSON.parse(message.message.content);
        if (hook && body.inputs.some((item: { body?: string }) => item.body === 'pressure-card')) {
          process.stdout.write(JSON.stringify({ type: 'control_request', request_id: 'pressure-card', request: { subtype: 'hook_callback',
            callback_id: hook, tool_use_id: 'original-call', input: { hook_event_name: 'PreToolUse', session_id: message.session_id,
              cwd: process.cwd(), transcript_path: '', permission_mode: 'default', tool_name: 'Bash', tool_use_id: 'original-call',
              tool_input: { command: 'publish' } } } }) + '\n');
        }
        producing ??= produce(message.session_id, cancel.signal);
      }
    }
  } finally {
    cancel.abort();
    await producing;
  }
}
