import { lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { denied, missing, type PathGuard } from './guard.js';

// Resolve gitfile and linked-worktree pointers before even a read-only Git
// probe. Keep Git bound to this verified admin directory during the command.
export function gitDirectories(guard: PathGuard, cwd: string) {
  function pointer(path: string) {
    return guard.inspect(path, obj => {
      if (obj.info.isDirectory()) return { directory: obj.path };
      return { text: guard.bytes(obj).toString('utf8').trimEnd() };
    });
  }
  function exists(path: string) {
    try { lstatSync(path); return true; } catch (error) { if (missing(error)) return false; throw error; }
  }
  let directory = cwd;
  let admin: string;
  let workTree: string | undefined;
  for (;;) {
    guard.inspect(directory, obj => { if (!obj.info.isDirectory()) denied(); });
    const dot = join(directory, '.git');
    if (exists(dot)) {
      const value = pointer(dot);
      if (value.directory) admin = value.directory;
      else {
        const match = /^gitdir: ([^\r\n\0]+)$/.exec(value.text ?? '');
        if (!match) denied();
        admin = resolve(directory, match[1]!);
      }
      workTree = directory;
      break;
    }
    if (exists(join(directory, 'HEAD')) && exists(join(directory, 'objects'))) { admin = directory; break; }
    const parent = dirname(directory);
    if (parent === directory) throw new Error('Workspace is not a Git repository');
    directory = parent;
  }
  const gitDir = guard.inspect(admin, obj => { if (!obj.info.isDirectory()) denied(); return obj.path; });
  const commonFile = join(gitDir, 'commondir');
  let commonDir = gitDir;
  if (exists(commonFile)) {
    const { text } = pointer(commonFile);
    if (!text || /[\r\n\0]/.test(text)) denied();
    commonDir = guard.inspect(resolve(gitDir, text), obj => { if (!obj.info.isDirectory()) denied(); return obj.path; });
  }
  for (const file of [join(gitDir, 'HEAD'), join(gitDir, 'index'), join(gitDir, 'config.worktree'), join(commonDir, 'config'),
    join(commonDir, 'objects'), join(commonDir, 'refs'), join(commonDir, 'packed-refs'), join(commonDir, 'worktrees')]) {
    if (exists(file)) guard.inspect(file, () => {});
  }
  return { gitDir, commonDir, workTree };
}
