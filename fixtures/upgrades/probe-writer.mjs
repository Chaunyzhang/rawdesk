// Run with the probed build's Node and engine entry. Only the company writer
// starts, on a disposable copy. It can commit mail, delivery and wakeup together.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

const [entry, presets] = process.argv.slice(2);
const { commands, path, instanceRoot, installedBuild } = JSON.parse(readFileSync(0, 'utf8'));
const company = commands[0].target;
const source = { deviceId: company.deviceId, instanceId: company.instanceId };
const caller = { source, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
// Restart the installed writer on this copy with its recorded build and epoch.
const db = new DatabaseSync(path, { readOnly: true });
let previous;
try {
  const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='runtime.writer' AND id='current'").get();
  if (row) previous = JSON.parse(row.value_json);
} finally { db.close(); }
const options = {
  instance: source, endpoint: { instanceId: source.instanceId, instanceRoot }, presets,
  launch: randomUUID(), build: previous?.build ?? installedBuild,
  previous: previous ? [previous] : [], initial: previous ? [] : [company],
};
const enrollment = new SharedArrayBuffer(4 + 128 + 65);
const writer = new Worker(entry, { workerData: { options, company, path, presets, enrollment } });
const exited = once(writer, 'exit');
const receipts = [];
try {
  for (const [id, command] of commands.entries()) {
    const reply = once(writer, 'message');
    writer.postMessage({ id, input: { command, caller } });
    const [message] = await Promise.race([reply, exited.then(([code]) => {
      throw new Error('Company writer exited before replying, code ' + code);
    })]);
    if (message.error) throw message.error;
    assert.equal(message.id, id);
    assert.equal(message.result?.status, 'received', JSON.stringify(message.result));
    assert.equal(message.result.result.messageId, command.params.messageId);
    assert.equal(message.result.result.deliveries[0]?.status, 'pending');
    receipts.push(message.result);
  }
} finally {
  writer.postMessage(null);
  const [code] = await exited;
  assert.equal(code, 0);
}
process.stdout.write(JSON.stringify(receipts));
