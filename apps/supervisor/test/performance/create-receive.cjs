// Loaded only in the measured engine. Observe its decoded local command frame once.
const readline = require('node:readline');
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
if (require('node:worker_threads').isMainThread) {
  const original = readline.createInterface;
  const inputs = new Set();
  let recorded = false;
  function onClose() {
    this.off('line', onLine);
    inputs.delete(this);
  }
  function onLine(line) {
    if (recorded || !line.includes('"organization.create"')) return;
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (frame?.kind !== 'command' || frame.request?.method !== 'organization.create') return;
    const receivedMs = Number(process.hrtime.bigint()) / 1e6; // test-rules: allow 只记录：各段时间点供排查，毫秒不进断言、不判快慢
    fs.writeFileSync('create-received.json', JSON.stringify({ commandId: frame.request.commandId, receivedMs }), { flag: 'wx' });
    recorded = true;
    for (const input of inputs) input.off('line', onLine).off('close', onClose);
    inputs.clear();
    readline.createInterface = original;
    syncBuiltinESMExports();
  }
  readline.createInterface = function (...args) {
    const input = original.apply(this, args);
    inputs.add(input);
    return input.on('line', onLine).once('close', onClose);
  };
  syncBuiltinESMExports();
}
