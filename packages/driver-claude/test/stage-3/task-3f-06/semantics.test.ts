import { expect, it } from 'vitest';
import { compareResumeEvidence } from '@rawdesk/contracts/session-resume';
import { claudeLaunchSemantics, claudeOpened, claudeResumeEvidence } from '../../../src/capabilities.js';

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

it('compares the launch model across initialization and business-input-free preparation', () => {
  const execution = { deviceId: 'device', instanceId: 'instance' };
  const workspaceIdentity = { workspace: { ownerDeviceId: 'device', rootId: 'root', relativePath: '.' }, volumeId: '1', fileId: '2' };
  const config = { executable: '/bin/claude', configDir: '/profile', model: 'sonnet',
    workspaceIdentity, settingsVersion: '1', accountRef: 'account', accountConfigVersion: '1' };
  const runtime = { execution, driverId: 'claude', configurationDigest: 'legacy', platform: 'darwin', authMode: 'subscription' as const };
  const launch = { cwd: '/work', args: ['--model=sonnet'], promptDigest: 'prompt', sdkVersion: 'sdk' };
  const resume = claudeLaunchSemantics(config, workspaceIdentity, launch.cwd, launch.args, { PreToolUse: [{ hooks: [] }] });
  const session = { tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 }, driverLaunchId: 'host', vendorInstanceId: 'cli' };
  const context = { launch: { ...launch, resume }, session, runtime };
  const round = { role: { ...execution, worldId: 'world', roleId: 'pm' }, sessionId: 'seat', occupancyGeneration: 1, roundId: 'round', attemptId: 'attempt' };
  const target = { round, vendorSessionId: 'native', vendorConnectionGeneration: 1 };
  const [opened, activity] = claudeOpened(context, config, target, 'open', { uuid: 'init', model: 'claude-sonnet-4-5-20250929' });
  const prepared = claudeResumeEvidence(context, undefined, 'initialize')!;
  expect(opened.actualModel).toBe('claude-sonnet-4-5-20250929');
  expect(JSON.parse(activity.body).launch).toEqual(launch);
  expect(prepared.sourceRef).toBe('initialize');
  expect(compareResumeEvidence(opened, { runtime: opened.runtime, resumeEvidence: prepared })).toBe('compatible');
  const other = claudeResumeEvidence({ ...context, launch: { ...launch, resume: { ...resume, model: 'opus' } } }, undefined, 'initialize')!;
  expect(compareResumeEvidence(opened, { runtime: opened.runtime, resumeEvidence: other })).toBe('incompatible');
});

it('normalizes prompt, argv spelling, order and short option boundaries before comparing both digests', () => {
  const workspace = { workspace: { ownerDeviceId: 'device', rootId: 'root', relativePath: '.' }, volumeId: '1', fileId: '2' };
  const project = (args: string[]) => claudeLaunchSemantics({ executable: '/cli', configDir: '/profile', model: 'sonnet' },
    workspace, '/work', args, { PreToolUse: [{ hooks: [] }] });
  const base = project(['--model=sonnet', '-x', '--settings=a=b', '--tools=default', '--permission-mode', 'plan']);
  expect.soft(project(['--model=sonnet', '-x', '--settings=a=b', '--tools=default', '--permission-mode', 'plan',
    '--append-system-prompt', '--private carry'])).toEqual(base);
  expect.soft(project(['--permission-mode=plan', '--settings', 'a=b', '--tools', 'default', '-x', '--model', 'sonnet',
    '--append-system-prompt=second carry'])).toEqual(base);
  expect.soft(project(['--tools=default', '-x'])).toEqual(project(['-x', '--tools', 'default']));
  expect.soft(project(['--model=opus']).executionDigest).not.toBe(project(['--model=sonnet']).executionDigest);
  expect.soft(project(['--permission-mode=plan', '--permission-mode=default']).authorizationDigest)
    .not.toBe(project(['--permission-mode=default', '--permission-mode=plan']).authorizationDigest);
  expect.soft(project(['--permission-mode=plan']).authorizationDigest).not.toBe(project(['--permission-mode=default']).authorizationDigest);
});
