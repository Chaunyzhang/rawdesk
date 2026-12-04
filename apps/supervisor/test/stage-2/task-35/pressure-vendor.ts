#!/usr/bin/env node
// Stream-json peer for the disposable instance. Each tree has its own cwd.
// The guardian withholds archive ACKs, then creates start-pressure only in hot
// workspaces. Stdin stays readable while the producer waits for pipe capacity.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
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
  for (let sent = 0; !signal.aborted && sent < 2 ** 30 + 2 ** 20;) {
    const row = JSON.stringify({ type: 'system', subtype: 'status', status: null, uuid: randomUUID(), session_id: sessionId }) + padding + '\n';
    if (!process.stdout.write(row)) await once(process.stdout, 'drain');
    if (!process.stderr.write('pressure stderr\n')) await once(process.stderr, 'drain');
    sent += Buffer.byteLength(row);
  }
}

if (import.meta.main) {
  let producing: Promise<void> | undefined;
  const cancel = new AbortController();
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      const message = JSON.parse(line);
      if (message.type === 'control_request') {
        if (message.request.subtype === 'interrupt') continue; // Simulated vendor supplies no ACK or terminal.
        const response = message.request.subtype === 'initialize'
          ? { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: ['default'] }
          : { added: ['rawdesk'], removed: [], errors: {} };
        process.stdout.write(JSON.stringify({ type: 'control_response', response: {
          subtype: 'success', request_id: message.request_id, response } }) + '\n');
      } else if (message.type === 'user') {
        process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', uuid: randomUUID(),
          session_id: message.session_id, model: 'pressure-fixture', tools: [], mcp_servers: [] }) + '\n');
        process.stdout.write(JSON.stringify({ ...message, isReplay: true }) + '\n');
        producing ??= produce(message.session_id, cancel.signal);
      }
    }
  } finally {
    cancel.abort();
    await producing;
  }
}
