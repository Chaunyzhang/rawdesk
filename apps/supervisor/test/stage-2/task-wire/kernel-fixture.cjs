// Only for the small simulated-kernel regression. The formal pressure matrix
// runs without this preload and reads all four kernel values on the holder.
const child = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { promisify } = require('node:util');
const { execFile, execFileSync, spawn } = child;
const run = promisify(execFile);
const sysctl = '/usr/sbin/sysctl';
child.execFile = (...args) => execFile(...args);
Object.defineProperty(child.execFile, promisify.custom, { value(file, args, ...rest) {
  if (file === sysctl && args[0] === '-n' && args.slice(1).join(' ') === 'kern.maxproc kern.maxfiles kern.num_files')
    return Promise.resolve({ stdout: '20000\n200000\n2000' });
  if (file === sysctl && args.length === 2 && args[1] === 'kern.bootsessionuuid') return Promise.resolve({ stdout: 'fixture-boot' });
  return run(file, args, ...rest);
} });
child.execFileSync = (file, args, ...rest) => file === sysctl &&
  args.join(' ') === '-n kern.maxproc kern.maxfiles kern.num_files kern.bootsessionuuid'
  ? Buffer.from('20000\n200000\n2000\nfixture-boot') : execFileSync(file, args, ...rest);
child.spawn = (file, args, options) => {
  if (typeof file === 'string' && file.endsWith('/rawdesk-tree-proxy') && process.env.RAWDESK_TEST_BOOT_PROBE) {
    options = { ...options, env: { ...options.env, DYLD_INSERT_LIBRARIES: process.env.RAWDESK_TEST_BOOT_PROBE } };
  }
  return spawn(file, args, options);
};
syncBuiltinESMExports();
