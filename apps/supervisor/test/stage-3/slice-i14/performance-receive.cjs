// Loaded only in the measured engine. Observe its decoded local command frame once.
const readline = require('node:readline');
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
if (require('node:worker_threads').isMainThread) {
  const original = readline.createInterface;
  readline.createInterface = function (...args) {
    const input = original.apply(this, args);
    input.on('line', line => {
      if (!line.includes('"organization.create"')) return;
      const { kind, request } = JSON.parse(line);
      if (kind !== 'command' || request?.method !== 'organization.create') return;
      const receivedMs = Number(process.hrtime.bigint()) / 1e6;
      fs.writeFileSync('create-received.json', JSON.stringify({ commandId: request.commandId, receivedMs }), { flag: 'wx' });
      readline.createInterface = original;
      syncBuiltinESMExports();
    });
    return input;
  };
  syncBuiltinESMExports();
}
