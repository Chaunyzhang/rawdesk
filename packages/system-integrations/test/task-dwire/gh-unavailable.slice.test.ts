import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { approvalCheckFailure, ExternalUnavailable, observeManagedTool, type ToolInvocation } from '../../src/git/managed-tools.js';

// The approval check observes a managed PR merge through gh before the owner's decision is recorded.
const merge = (cwd: string): ToolInvocation => ({ tool: 'gh', cwd, args: ['-R', 'studio/app', 'pr', 'merge', '22', '--squash'] });
let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'rawdesk-dwire-gh-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// The real observation invokes "gh pr view". Use Node as the executable and its
// first argument ("pr") as the fixture script on every platform.
function gh(stderr: string, exitCode: number) {
  writeFileSync(join(dir, 'pr'), `console.error(${JSON.stringify(stderr)}); process.exitCode = ${exitCode};`);
  return { git: 'git', gh: process.execPath };
}

// Starting the gh subprocess can exceed the default timeout during the full suite.
it.each([
  ['gh is not signed in', 'You are not logged into any GitHub hosts. To log in, run: gh auth login', 4],
  ['GitHub is unreachable', 'error connecting to api.github.com', 1],
])('reports EXTERNAL_UNAVAILABLE when %s', async (_, stderr, exitCode) => {
  const env = { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: dir };
  const failure = await observeManagedTool(gh(stderr, exitCode), merge(dir), env).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ExternalUnavailable);
  expect(failure).toMatchObject({ cause: { code: exitCode, stderr: expect.stringContaining(stderr) } });
  expect(approvalCheckFailure(failure, 'c-1')).toMatchObject({ code: 'EXTERNAL_UNAVAILABLE', retry: 'sameCommand', correlationId: 'c-1' });
}, 30_000);

it('keeps HOST_OFFLINE when the failure is not the external service', () => {
  // For example the driver host did not answer the probe of the original call.
  expect(approvalCheckFailure(new Error('channel closed'), 'c-2')).toMatchObject({ code: 'HOST_OFFLINE', retry: 'sameCommand' });
});
