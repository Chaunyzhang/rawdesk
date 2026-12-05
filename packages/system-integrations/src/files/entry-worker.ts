// Run with cwd set to the requested directory. The relative operation below
// uses the child's actual cwd, including if its original pathname is rebound.
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const [volume, inode, operation, name, arg] = process.argv.slice(2);
if (!name || name === '.' || name === '..' || name !== basename(name) || name.includes('\0')) process.exit(1);
const cwd = statSync('.', { bigint: true });
if (String(cwd.dev) !== volume || String(cwd.ino) !== inode) process.exit(3);

try {
  switch (operation) {
    case 'mkdir': mkdirSync(name); break;
    case 'stage': {
      const fd = openSync(name, 'wx', 0o600);
      try {
        writeFileSync(fd, readFileSync(0));
        if (process.platform !== 'win32') fchmodSync(fd, Number(arg));
        fsyncSync(fd);
        const info = fstatSync(fd, { bigint: true });
        process.stdout.write(JSON.stringify({ volumeId: String(info.dev), fileId: String(info.ino), stamp: String(info.ctimeNs) }));
      } catch (error) {
        const opened = fstatSync(fd, { bigint: true }), entry = lstatSync(name, { bigint: true, throwIfNoEntry: false });
        if (entry && entry.dev === opened.dev && entry.ino === opened.ino) unlinkSync(name);
        throw error;
      } finally { closeSync(fd); }
      break;
    }
    case 'create': {
      const source = openSync(arg!, process.platform === 'win32' ? 'r+' : 'r');
      try {
        linkSync(arg!, name);
        unlinkSync(arg!);
        fsyncSync(source);
      } finally { closeSync(source); }
      break;
    }
    case 'unlink': unlinkSync(name); break;
    default: process.exit(1);
  }
  if (process.platform !== 'win32') {
    const directory = openSync('.', constants.O_RDONLY);
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }
} catch (error) {
  const code = (error as NodeJS.ErrnoException).code;
  process.exit(code === 'EEXIST' ? 3 : code === 'ENOENT' ? 5 : code === 'EXDEV' ? 2 : 1);
}
