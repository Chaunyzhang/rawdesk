import { expect, it } from 'vitest';
import { sampleTimeline, inboxItem, item, roundRef, worlds, type World } from '../../src/ui/features/desk/fixtures.js';
import { chatView } from '../../src/ui/features/desk/view.js';

const base = worlds.typical;
const roleId = base.chat.roleId;
const seat = base.organization.worlds[0]!.roles.find((r) => r.address.roleId === roleId)!;
const modes = [
  { mode: 'default', name: 'Default', description: 'Ask before edits and commands.', asks: true, isDefault: true },
  { mode: 'plan', name: 'Plan mode', asks: true },
];
const seated = (permissionMode?: string): World => ({
  ...base,
  seats: new Map([[roleId, { bindingVersion: 1, occupancyGeneration: 1, scope: { scope: 'world', worldId: seat.address.worldId }, driverId: 'claude', ...(permissionMode ? { permissionMode } : {}) }]]),
  permissionModes: new Map([['claude', modes]]),
});

it('offers the mode button only when the engine reports the Agent\'s modes', () => {
  expect(chatView({ ...base, seats: new Map(), permissionModes: new Map() }).permission).toBeUndefined();
  expect(chatView({ ...seated(), permissionModes: new Map() }).permission)
    .toEqual({ modes: [], current: '', pendingLabel: '默认权限' });
  expect(chatView({ ...seated('plan'), permissionModes: new Map() }).permission)
    .toMatchObject({ modes: [], current: 'plan', pendingLabel: expect.any(String) });
  expect(chatView(seated()).permission).toEqual({ modes, current: '' });
  expect(chatView(seated('plan')).permission).toEqual({ modes, current: 'plan' });
});

it('puts the Agent\'s question in the chat as a card with allow and deny, not as a reminder', () => {
  const ask = inboxItem('perm-1', 'execution.permissionPending', roleId, `${roleId}-chat`, 'action-1', 'Bash\n{"command":"rm -rf build"}');
  const w: World = { ...base, inbox: { ...base.inbox, items: [...base.inbox.items, ask] } };
  const view = chatView(w);
  const card = view.asks.find((a) => a.id === 'perm-1')!;
  expect(card).toMatchObject({ options: ['允许', '拒绝'], answerable: true, choiceOnly: true });
  // 一行的命令接在那句话里，不另起代码块
  expect(card.report).toBe('请求运行 `rm -rf build`');
  expect(view.reminders.some((r) => r.id === 'perm-1')).toBe(false);
});

it('keeps an answered question in the round of the call it asked about, with the answer in words', () => {
  const ref = roundRef(roleId, 77);
  const call = item(ref, 0, 'toolCall', '{}', { toolName: 'Write', toolCallId: 't-1' });
  const answered = { ...inboxItem('perm-2', 'execution.permissionPending', roleId, `${roleId}-chat`, call.sourceId, 'Write\n{"file_path":"/repo/a.txt"}', 'resolved'),
    responses: [{ kind: 'answer', option: 'deny' }] } as unknown as World['inbox']['items'][number];
  const w: World = {
    ...base,
    inbox: { ...base.inbox, items: [...base.inbox.items, answered] },
    chat: { ...base.chat, timeline: sampleTimeline([{ round: ref, state: 'released', items: [call], unavailable: [] }]) },
  };
  const card = chatView(w).rounds.find((r) => r.id === ref.roundId)!.cards.find((c) => c.id === 'perm-2')!;
  expect(card).toMatchObject({ status: 'resolved', answer: '拒绝' });
  expect(card.report).toBe('请求执行 `Write`：`/repo/a.txt`');
});

it('gives a multi-line or long command its own code block', () => {
  const long = 'pnpm exec vitest run --exclude target --reporter verbose packages/domains/occupancy/test/stage-3';
  const asks = [
    inboxItem('perm-3', 'execution.permissionPending', roleId, `${roleId}-chat`, 'action-3', `Bash\n${JSON.stringify({ command: 'git add .\ngit commit -m wip' })}`),
    inboxItem('perm-4', 'execution.permissionPending', roleId, `${roleId}-chat`, 'action-4', `Bash\n${JSON.stringify({ command: long })}`),
  ];
  const w: World = { ...base, inbox: { ...base.inbox, items: [...base.inbox.items, ...asks] } };
  const reports = chatView(w).asks.filter((a) => a.id === 'perm-3' || a.id === 'perm-4').map((a) => a.report);
  expect(reports).toEqual(['请求执行 `Bash`\n\n```sh\ngit add .\ngit commit -m wip\n```', `请求执行 \`Bash\`\n\n\`\`\`sh\n${long}\n\`\`\``]);
});
