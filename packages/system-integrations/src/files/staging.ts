import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { directoryEntry, holdStage } from './directory-entry.js';
import { identity, missing, type OpenObject } from './guard.js';
import type { FileIdentity } from '@rawdesk/contracts/work';

export function stageArea(store: string, parent: OpenObject, onTarget: boolean, skipSync = false) {
  const directory = onTarget ? parent.path : store;
  const fd = onTarget ? parent.fd : process.platform === 'darwin' ? openSync(store, 'r') : undefined;
  const pinned = onTarget && process.platform === 'linux' ? '/proc/' + process.pid + '/fd/' + fd : directory;
  const viaChild = onTarget && process.platform !== 'linux';
  let worker: Awaited<ReturnType<typeof holdStage>> | undefined;
  return {
    fd, directory,
    path: (name: string) => join(pinned, name),
    async write(name: string, bytes: Buffer, mode: number) {
      if (viaChild) {
        worker = await holdStage(parent, name, mode, bytes);
        return { id: worker.id, stamp: worker.stamp };
      }
      const file = openSync(join(pinned, name), 'wx', mode);
      try {
        writeFileSync(file, bytes); if (!skipSync) fsyncSync(file);
        const info = fstatSync(file, { bigint: true });
        return { id: identity(info), stamp: info.ctimeNs };
      } catch (error) {
        const opened = fstatSync(file, { bigint: true }), path = join(pinned, name);
        const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (entry && entry.dev === opened.dev && entry.ino === opened.ino) unlinkSync(path);
        throw error;
      } finally { closeSync(file); }
    },
    async remove(name: string, owned: FileIdentity[]) {
      try {
        if (worker) return await worker.remove(owned);
        if (viaChild) parent.verify();
        const current = identity(lstatSync(join(pinned, name), { bigint: true }));
        if (!owned.some(id => id.volumeId === current.volumeId && id.fileId === current.fileId)) return false;
        if (viaChild) await directoryEntry(parent, 'unlink', name, JSON.stringify(current));
        else unlinkSync(join(pinned, name));
      } catch (error) { if (!missing(error)) throw error; }
      return true;
    },
    async close() {
      if (worker) await worker.close();
      if (!onTarget && fd !== undefined) closeSync(fd);
    },
  };
}
