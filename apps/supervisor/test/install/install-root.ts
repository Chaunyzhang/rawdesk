import { chmod, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function withRoot(run: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rawdesk-s3-6-')));
  async function writable(path: string) {
    await chmod(path, 0o700);
    for (const item of await readdir(path, { withFileTypes: true })) {
      if (item.isDirectory()) await writable(join(path, item.name));
      else if (item.isFile()) await chmod(join(path, item.name), 0o600);
    }
  }
  try { await run(root); } finally {
    await writable(root);
    await rm(root, { recursive: true, force: true });
  }
}
