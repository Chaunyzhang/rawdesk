import { expect, it } from 'vitest';
import { claudeLaunchSemantics } from '../../../src/capabilities.js';

it('compares the recorded SDK invocation across streaming, scoped tools and working profiles', () => {
  const workspace = { workspace: { ownerDeviceId: 'device', rootId: 'root', relativePath: '.' }, volumeId: '1', fileId: '2' };
  const config = { executable: '/bin/claude', configDir: '/profile', model: 'medium' };
  const project = (args: string[], matcher = 'Bash') => claudeLaunchSemantics(config, workspace, '/work', args,
    { PreToolUse: [{ hooks: [], matcher }] });
  const args = ['--model=medium', '--permission-prompt-tool=stdio', '--tools=default'];
  const old = project([...args, '--session-id=original']);
  expect(project(['--include-partial-messages', '--resume=original', ...args])).toEqual(old);
  expect(project([...args, '--plugin-dir', '/plugin']).executionDigest).not.toBe(old.executionDigest);
  expect(project([...args, '--allowedTools=Read']).authorizationDigest).not.toBe(old.authorizationDigest);
  expect(project(args, 'Write').authorizationDigest).not.toBe(old.authorizationDigest);
});
