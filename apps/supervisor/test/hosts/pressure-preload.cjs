// Instrument only disposable test processes with writer settings and recycle RSS triggers.
const fs = require('node:fs');
const { join } = require('node:path');
const { channel } = require('node:diagnostics_channel');
const root = __dirname;
channel('rawdesk.writer-settings').subscribe(value => fs.writeFileSync(join(root, 'writer-settings'), JSON.stringify(value)));

// The recycle regression exercises the real RSS monitor in exactly one live
// test host. The retained CLI and callback do not see this test signal.
if (process.argv.includes('--shared-host') && fs.existsSync(join(root, 'recycle-probe'))) {
  let load;
  process.once('SIGWINCH', () => {
    load = Buffer.alloc(520 * 1024 ** 2, 1);
    process.once('exit', () => { load = undefined; });
  });
}
