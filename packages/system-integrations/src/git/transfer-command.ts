import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { devNull } from 'node:os';
import { createInterface } from 'node:readline';
import { conflict } from '../files/guard.js';

export type Repository = { cwd: string; env: NodeJS.ProcessEnv; verify(): void };

export function workspaceGit(gitPath: () => Promise<string>) {
  let executable: string | undefined;

  async function start(repo: Repository, args: string[], stdio: SpawnOptions['stdio'], signal?: AbortSignal) {
    if (!executable) {
      executable = await gitPath().catch(cause => {
        throw Object.assign(new Error('Git executable unavailable', { cause }), { code: 'EXTERNAL_UNAVAILABLE' });
      });
    }
    signal?.throwIfAborted();
    repo.verify();
    const child = spawn(executable, ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + devNull, ...args], {
      cwd: repo.cwd, env: repo.env, windowsHide: true, stdio, signal,
    });
    const done = exit(child);
    void done.catch(() => {});
    child.stdin?.on('error', () => {});
    return { child, done };
  }

  async function run(repo: Repository, args: string[], signal?: AbortSignal, input?: Buffer | string) {
    const { child, done } = await start(repo, args, ['pipe', 'pipe', 'pipe'], signal);
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    child.stdout!.on('data', bytes => stdout.push(bytes));
    child.stderr!.on('data', bytes => stderr.push(bytes));
    child.stdin!.end(input);
    const code = await done;
    if (code !== 0) throw Object.assign(new Error('Git checkout operation refused'), {
      code, stderr: Buffer.concat(stderr).toString('utf8'),
    });
    repo.verify();
    return Buffer.concat(stdout);
  }

  async function streams(repo: Repository, args: string[], stdio: SpawnOptions['stdio'], signal: AbortSignal, input?: string) {
    const { child, done } = await start(repo, args, stdio, signal);
    if (input !== undefined) child.stdin!.end(input);
    if (await done !== 0) conflict();
    repo.verify();
  }

  async function refreshIndex(repo: Repository, signal: AbortSignal) {
    await run(repo, ['update-index', '-q', '--refresh'], signal).catch(error => {
      // Git reports unstaged or missing files with exit 1 and still refreshes
      // clean entries. A real error must stop the checkout.
      if (error.code !== 1) throw error;
    });
  }

  async function updateRef(repo: Repository, ref: string, oid: string, expected: string, detach: boolean,
    apply: () => Promise<void>, signal: AbortSignal) {
    const { child, done } = await start(repo, ['update-ref', '--stdin'], ['pipe', 'pipe', 'ignore'], signal);
    const replies = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
    async function reply(line: string) {
      const next = await replies.next();
      if (next.done || next.value !== line + ': ok') conflict();
    }
    try {
      const update = (name: string) => 'option no-deref\nupdate ' + name + ' ' + oid + ' ' + expected + '\n';
      child.stdin!.write('start\n' + update(ref) + (detach ? update('HEAD') : '') + 'prepare\n');
      await reply('start');
      await reply('prepare');
      await apply();
      repo.verify();
      signal.throwIfAborted();
      child.stdin!.end('commit\n');
      await reply('commit');
      if (await done !== 0) conflict();
    } finally {
      child.stdin!.destroy();
      await done;
    }
  }

  return { run, streams, refreshIndex, updateRef, async text(...args: Parameters<typeof run>) {
    return (await run(...args)).toString('utf8').trimEnd();
  } };
}

function exit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let failure: Error | undefined;
    child.once('error', error => { failure = error; });
    child.once('close', status => { if (failure) reject(failure); else resolve(status); });
  });
}
