import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { directoryEntry } from './directory-entry.js';
import { identity, missing, type OpenObject } from './guard.js';
import type { FileIdentity } from '@rawdesk/contracts/work';

export function stageArea(store: string, parent: OpenObject, onTarget: boolean) {
  const directory = onTarget ? parent.path : store;
  const fd = onTarget ? parent.fd : openSync(store, 'r');
  const pinned = onTarget && process.platform === 'linux' ? '/proc/' + process.pid + '/fd/' + fd : directory;
  const viaChild = onTarget && process.platform !== 'linux';
  return {
    fd, directory,
    path: (name: string) => join(pinned, name),
    write(name: string, bytes: Buffer, mode: number) {
      if (viaChild) {
        const row = JSON.parse(directoryEntry(parent, 'stage', name, String(mode), bytes)) as FileIdentity & { stamp: string };
        return { id: { volumeId: row.volumeId, fileId: row.fileId }, stamp: BigInt(row.stamp) };
      }
      const file = openSync(join(pinned, name), 'wx', mode);
      try {
        writeFileSync(file, bytes); fsyncSync(file);
        const info = fstatSync(file, { bigint: true });
        return { id: identity(info), stamp: info.ctimeNs };
      } catch (error) {
        const opened = fstatSync(file, { bigint: true }), path = join(pinned, name);
        const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (entry && entry.dev === opened.dev && entry.ino === opened.ino) unlinkSync(path);
        throw error;
      } finally { closeSync(file); }
    },
    remove(name: string, owned: FileIdentity[]) {
      try {
        if (onTarget) parent.verify();
        const current = identity(lstatSync(join(pinned, name), { bigint: true }));
        if (!owned.some(id => id.volumeId === current.volumeId && id.fileId === current.fileId)) return false;
        if (viaChild) directoryEntry(parent, 'unlink', name);
        else unlinkSync(join(pinned, name));
      } catch (error) { if (!missing(error)) throw error; }
      return true;
    },
    close() { if (!onTarget) closeSync(fd); },
  };
}
