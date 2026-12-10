import { expect, it, vi } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { sendClaudeMail, translateClaudeControlLine } from '../../../src/control.js';
import { claudeReceivedPrompt, type AppliedConfig, type ClaudeRound } from '../../../src/events.js';
import { claudeContent } from '../../../src/sdk.js';

const image = { mediaType: 'image/png', path: '/copy/a.png', data: 'AAAA' };
const block = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };

it('keeps the plain string without images and puts image blocks after the text otherwise', () => {
  expect(claudeContent('round')).toBe('round');
  expect(claudeContent('round', [])).toBe('round');
  expect(claudeContent('round', [image, { mediaType: 'image/jpeg', path: '/copy/b.jpg', data: 'BBBB' }])).toEqual([{ type: 'text', text: 'round' }, block,
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } }]);
});

it('recognizes the echoed prompt with its images, but not a tool result or an image-only message', () => {
  const user = (content: unknown) => ({ type: 'user', uuid: 'p', parent_tool_use_id: null, message: { role: 'user', content } }) as unknown as SDKMessage;
  expect(claudeReceivedPrompt(user('round'), 'p')).toBe(true);
  expect(claudeReceivedPrompt(user([{ type: 'text', text: 'round' }, block]), 'p')).toBe(true);
  expect(claudeReceivedPrompt(user([block]), 'p')).toBe(false);
  expect(claudeReceivedPrompt(user([{ type: 'tool_result', tool_use_id: 't', content: 'x' }]), 'p')).toBe(false);
});

it('sends mid-round owner mail with its attachments shown and its images attached', async () => {
  const world = { deviceId: 'desk', instanceId: 'test', worldId: 'world' };
  const target = { round: { role: { ...world, roleId: 'worker' }, sessionId: 's', occupancyGeneration: 1, roundId: 'r', attemptId: 'a' },
    vendorSessionId: 'claude', vendorConnectionGeneration: 1 };
  const owner = { messageId: 'm', body: '看图', conversationId: 'owner/worker', sender: { ...world, kind: 'owner' as const, subjectId: 'owner' } };
  const shown = { ...owner, attachments: [{ name: 'a.png', mediaType: 'image/png', byteLength: 3, path: '/copy/a.png', shownAsImage: true }] };
  const state: { active?: ClaudeRound } = { active: { live: { target, consumptionId: 'c', pendingRequests: [] }, openRequestId: 'o', promptId: 'p',
    messageIds: ['x'], accepted: true, consumed: true, model: 'm', accountRef: 'acc', usage: {} } };
  const config: AppliedConfig = { cwd: '/tmp', tree: { launchId: 'l', treeId: 't', treeGeneration: 1 },
    workspaceIdentity: { workspace: { ownerDeviceId: 'desk', rootId: 'w', relativePath: '.' }, fileId: 'f', volumeId: 'v' },
    accountRef: 'acc', accountConfigVersion: '1', settingsVersion: '1', driverVersion: '0.3.316' };
  // The original prompt's replay registers the round for in-round input, as in a live session.
  translateClaudeControlLine(state.active!, config, JSON.stringify({ session_id: 'claude', type: 'user', uuid: 'p', isReplay: true,
    message: { role: 'user', content: 'initial' } }), 1, 10);
  const store = { async update<T>(fn: (s: typeof state) => T) { return fn(state); } };
  const handle = { send: vi.fn() };
  const header = { requestId: 'r', protocolMajor: 1, sender: world, receiver: world, engineLaunchId: 'e', connectionGeneration: 1 };
  await sendClaudeMail(store as never, () => handle, header, { target, promptId: '00000000-0000-4000-8000-000000000001', inputs: [owner] },
    { inputs: [shown], images: [image] });
  expect(handle.send).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001', [
    { type: 'text', text: '以下为轮中来信。\n' + JSON.stringify([{ ...shown, priority: '老板，优先' }]) }, block]);
});
