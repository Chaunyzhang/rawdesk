// Instrument only disposable test processes. Archive ACKs are held outside the
// writer queue. The other sockets, including control and stdin, stay live.
const fs = require('node:fs');
const net = require('node:net');
const { join } = require('node:path');
const { channel } = require('node:diagnostics_channel');
const { syncBuiltinESMExports } = require('node:module');
const { isMainThread, threadId } = require('node:worker_threads');
const root = __dirname;
const trace = join(root, 'trace-' + process.pid + '-' + threadId);
channel('rawdesk.control-timing').subscribe(value => fs.appendFileSync(trace, JSON.stringify(value) + '\n'));
channel('rawdesk.writer-settings').subscribe(value => fs.writeFileSync(join(root, 'writer-settings'), JSON.stringify(value)));
const connect = net.createConnection;
net.createConnection = function(...args) {
  const socket = connect.apply(net, args);
  if (typeof args[0] === 'string' && args[0].endsWith('/archive.sock')) {
    const finish = socket.end.bind(socket);
    const end = (...data) => data.length && fs.existsSync(join(root, 'delay-ack-fin'))
      ? (socket.write(...data), socket) : finish(...data);
    socket.end = function(...data) {
      if (!fs.existsSync(join(root, 'hold-archive'))) return end(...data);
      const wait = setInterval(() => {
        if (!fs.existsSync(join(root, 'hold-archive')) || socket.destroyed) {
          clearInterval(wait);
          if (!socket.destroyed) end(...data);
        }
      }, 25);
      return socket;
    };
  }
  return socket;
};
syncBuiltinESMExports();
if (isMainThread) {
  const { startProcessTiming } = require('./control-timing.cjs');
  let finish;
  function start() {
    if (finish) return;
    finish = startProcessTiming();
    fs.writeFileSync(join(root, 'sampling-' + process.pid), '');
  }
  function stop() {
    if (!finish) return;
    const file = join(root, 'timing-' + process.pid);
    fs.writeFileSync(file + '.tmp', JSON.stringify(finish()));
    fs.renameSync(file + '.tmp', file);
    finish = undefined;
  }
  process.on('SIGUSR2', () => fs.existsSync(join(root, 'sample-active')) ? start() : stop());
  process.once('exit', stop);
  if (process.argv.includes('--shared-host')) {
    fs.writeFileSync(join(root, 'sampler-ready-' + process.pid), '');
    if (fs.existsSync(join(root, 'sample-active'))) start();
  }
}

// The recycle regression exercises the real RSS monitor in exactly one live
// test host. The retained CLI and callback do not see this test signal.
if (process.argv.includes('--shared-host') && fs.existsSync(join(root, 'recycle-probe'))) {
  let load;
  process.once('SIGWINCH', () => {
    load = Buffer.alloc(520 * 1024 ** 2, 1);
    process.once('exit', () => { load = undefined; });
  });
}
