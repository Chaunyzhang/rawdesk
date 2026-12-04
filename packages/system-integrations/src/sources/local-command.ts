import { spawn } from 'node:child_process';
import type { SourceDefinition, SourcePage } from '@rawdesk/contracts/collaboration';
import { getValidator } from '@rawdesk/contracts/collaboration/validate';

const validPage = getValidator('#/definitions/SourcePage');

export async function readLocalSource(
  source: Pick<SourceDefinition, 'executable' | 'argv'>, cursor: unknown, cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal,
): Promise<SourcePage> {
  const input = JSON.stringify(cursor) + '\n';
  const child = spawn(source.executable, source.argv, { cwd, env, signal, stdio: ['pipe', 'pipe', 'ignore'] });
  const exit = new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(new Error('Source command could not start')));
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Source command exited unsuccessfully')));
  });
  const sent = new Promise<void>((resolve, reject) => {
    child.stdin.once('error', () => reject(new Error('Source command did not read its cursor')));
    child.stdin.end(input, resolve);
  });
  const [, , output] = await Promise.all([exit, sent, child.stdout.toArray()]);
  let page: unknown;
  try { page = JSON.parse(Buffer.concat(output).toString('utf8')); }
  catch { throw new Error('Source command did not return a JSON page'); }
  if (!validPage(page)) throw new Error('Invalid source page');
  return page as SourcePage;
}
