import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { Draft } from '../../src/preload/mail.js';
import { message, occupancy, position, worlds } from '../../src/ui/features/desk/fixtures.js';
import { RealDesk } from '../../src/ui/features/desk/real.js';
import type { Timeline } from '../../src/ui/features/desk/timeline.js';
import { chatView, sidebarView } from '../../src/ui/features/desk/view.js';
import { ChatPage } from '../../src/ui/pages/ChatPage.js';
import { ChatPage as ProChatPage } from '../../src/ui/extensions/pro/views/chat/ChatPage.js';

const ok = <T,>(value: T) => ({ ok: true, value });
const offline = { ok: false, error: { code: 'HOST_OFFLINE', location: 'test' } };
const row = (id: string) => ({ kind: 'message' as const, commitSequence: 1, status: 'consumed' as const,
  value: message(id, 'owner/ceo', id, 'ceo') });
const page = (name: string, cursor?: string): Timeline => ({ entries: [row(name)],
  position: { ...position(name), ...(cursor && { nextCursor: cursor }) } });

// Freeze automatic polls and follow-up pulls to inspect each intermediate renderer state.
function setup() {
  const timeline = vi.fn(), send = vi.fn(), query = vi.fn(), upload = vi.fn(), matchesUpload = vi.fn();
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {}, rawdeskAgents: { icons: async () => ({}) },
    rawdeskFiles: { upload, matchesUpload }, rawdeskMail: { send }, rawdeskOriginals: { timeline }, rawdeskIntervention: { query } });
  vi.spyOn(RealDesk.prototype as unknown as { start(): Promise<void> }, 'start').mockResolvedValue(undefined);
  const desk = new RealDesk();
  desk['refresh'] = desk['pull'] = async () => {};
  desk['company'] = worlds.zero.organization.worlds[0]!;
  desk.world.organization = worlds.zero.organization;
  desk.world.occupancy.set('ceo', occupancy('ceo', 'none'));
  desk.route.roleId = 'ceo';
  const world = () => desk.worldFor('ceo');
  const view = () => chatView(world());
  const read = () => desk['readChat']('ceo');
  const render = (Page: typeof ProChatPage | typeof ChatPage) => renderToStaticMarkup(
    <Page sidebar={sidebarView(world())} chat={view()} focus={0} />).replace(/<[^>]+>/g, '');
  return { desk, timeline, send, upload, matchesUpload, query, view, world, read, render };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('ends the first load on offline and rejected IPC, then clears the error on a successful empty retry', async () => {
  const { desk, timeline, view, read, render } = setup();
  timeline.mockResolvedValueOnce(offline).mockRejectedValueOnce(new Error('private detail'))
    .mockResolvedValueOnce(ok({ entries: [], position: position('empty') }));
  const changed = vi.fn();
  desk.subscribe(changed);
  await read();
  expect(view().loading).toBeFalsy();
  expect(changed).toHaveBeenCalled();
  for (const Page of [ChatPage, ProChatPage]) {
    const text = render(Page);
    expect(text).toMatch(/对话加载失败.*无法连接后台服务.*重试/s);
    expect(text).not.toMatch(/正在加载对话|说点什么/);
  }
  await desk.retryChat();
  expect(view().loading).toBeFalsy();
  expect(view().error).toContain('对话加载失败');
  expect(view().error).not.toContain('private detail');
  await desk.retryChat();
  expect(view().error).toBeUndefined();
  expect(view().rounds).toEqual([]);
  expect(view().loading).toBeFalsy();
});

it('keeps last good history on disconnect, recovers on unchanged and discards history if access is revoked', async () => {
  const { timeline, read, view, world } = setup();
  const snapshot = { ...page('上次内容'), historyTag: 'a' };
  timeline.mockResolvedValueOnce(ok(snapshot)).mockResolvedValueOnce(offline)
    .mockResolvedValueOnce(ok({ ...snapshot, unchanged: true, entries: [] }))
    .mockResolvedValueOnce({ ok: false, error: { code: 'ACCESS_DENIED' } });
  await read();
  await read();
  expect(view().error).toContain('未同步');
  expect(world().chat.timeline.entries).toEqual(snapshot.entries);
  await read();
  expect(view().error).toBeUndefined();
  await read();
  expect(view().error).toContain('无权');
  expect(world().chat.timeline.entries).toEqual([]);
  expect(world().chat.timeline.historyTag).toBeUndefined();
});

it('shows sending and accepted before the timeline takes over the same id, keeping the delivery contingent on evidence', async () => {
  const { desk, send, timeline, read, view, render } = setup();
  const ack = Promise.withResolvers<unknown>();
  send.mockReturnValueOnce(ack.promise);
  const sending = desk.send('ceo', '下一步');
  const id = view().queued[0]!.id;
  expect(view().queued[0]?.delivery).toBe('sending');
  expect(view().starting).toBe(false);
  for (const Page of [ChatPage, ProChatPage]) expect(render(Page)).toContain('发送中');
  ack.resolve({ status: 'received' });
  await sending;
  expect(view().queued[0]?.delivery).toBe('accepted');
  for (const Page of [ChatPage, ProChatPage]) expect(render(Page)).toContain('已受理');
  desk.world.occupancy.set('ceo', occupancy('ceo', 'inRound'));
  timeline.mockResolvedValueOnce(ok({ ...page('mail'), entries: [{ ...row(id), status: 'received', deliveryState: 'queued' }] }))
    .mockResolvedValueOnce(ok({ ...page('mail'), entries: [row(id)] }));
  await read();
  expect(view().queued.map(a => [a.id, a.delivery])).toEqual([[id, 'queued']]);
  await read();
  expect(view().queued).toEqual([]);
  expect(view().rounds[0]?.asks[0]?.delivery).toBeUndefined();
});

it('never revives a bubble on a late receipt or offers a retry while reconciliation is pending', async () => {
  const { desk, send, timeline, read, view } = setup();
  const ack = Promise.withResolvers<unknown>();
  send.mockReturnValueOnce(ack.promise).mockResolvedValueOnce({ status: 'needsReconciliation', error: { code: 'EFFECT_UNKNOWN' } });
  const sending = desk.send('ceo', '一');
  const id = view().queued[0]!.id;
  timeline.mockResolvedValueOnce(ok({ ...page('mail'), entries: [row(id)] }));
  await read();
  ack.resolve({ status: 'received' });
  await sending;
  expect(view().queued).toEqual([]);
  await desk.send('ceo', '二');
  const waiting = view().queued[0]!;
  expect(waiting.delivery).toBe('unconfirmed');
  await desk.resend('ceo', waiting.id);
  expect(send).toHaveBeenCalledTimes(2);
});

it('shows 同步中 on received mail from another role until the delivery query proves its state', async () => {
  const { desk, query, timeline, read, view } = setup();
  desk.world.occupancy.set('ceo', occupancy('ceo', 'inRound'));
  const queued = Promise.withResolvers<unknown>();
  query.mockReturnValue(queued.promise);
  const value = message('foreign', 'group/work', '来信', 'ceo', 'other');
  timeline.mockResolvedValue(ok({ ...page('mail'), entries: [{ ...row('foreign'), value, status: 'received' }] }));
  const reading = read();
  await Promise.resolve();
  expect(view().queued[0]).toMatchObject({ delivery: 'syncing', side: 'agent' });
  queued.resolve(ok({ messages: [{ message: value, state: 'nextRound' }] }));
  await reading;
  expect(view().queued[0]?.delivery).toBe('afterRound');
});

const files = ['A', 'B'].map(name => ({ name, path: `/test/${name}`, mediaType: 'text/plain', id: name }));

it.each([true, false])('reuses only unchanged files from the same draft and sends once on double retry (unchanged %s)', async unchanged => {
  const { desk, upload, matchesUpload, send, view, render } = setup();
  upload.mockResolvedValueOnce(ok({ name: 'A', rev: 1 })).mockResolvedValueOnce(offline)
    .mockImplementation(async (_, source) => ok({ name: source.name, rev: 2 }));
  matchesUpload.mockResolvedValue(unchanged);
  send.mockResolvedValue({ status: 'received' });
  await desk.send('ceo', '附件', undefined, files);
  expect(send).not.toHaveBeenCalled();
  const failed = view().queued[0]!;
  expect(failed.delivery).toBe('failed');
  for (const Page of [ChatPage, ProChatPage]) expect(render(Page)).toMatch(/附件「B」上传失败.*无法连接后台服务.*重试/s);
  await Promise.all([desk.resend('ceo', failed.id), desk.resend('ceo', failed.id)]);
  expect(upload.mock.calls.map(c => c[1].name)).toEqual(unchanged ? ['A', 'B', 'B'] : ['A', 'B', 'A', 'B']);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0]).toMatchObject({ messageId: failed.id,
    attachments: [{ name: 'A', rev: unchanged ? 1 : 2 }, { name: 'B', rev: 2 }] });
  expect(view().queued[0]?.delivery).toBe('accepted');
  expect(view().queued[0]?.failReason).toBeUndefined();
});

it('pins the command, message and complete attachments after a send attempt, never sharing another draft’s receipts', async () => {
  const { desk, upload, matchesUpload, send } = setup();
  upload.mockImplementation(async (_, file) => ok({ name: file.name }));
  send.mockResolvedValueOnce({ status: 'failed', error: offline.error }).mockResolvedValue({ status: 'received' });
  await desk.send('ceo', '附件', undefined, files);
  const draft = send.mock.calls[0]![0] as Draft;
  await desk.resend('ceo', draft.messageId);
  expect(send.mock.calls[1]![0]).toEqual(draft);
  expect(upload).toHaveBeenCalledTimes(2);
  await desk.send('ceo', '附件', undefined, files);
  expect(upload).toHaveBeenCalledTimes(4);
  expect(matchesUpload).not.toHaveBeenCalled();
});

it('conditionally refreshes three pages and interprets a changed page delta against just its prior first page', async () => {
  const { desk, timeline, world, read } = setup();
  const requests: { cursor?: string; ifTag?: string }[] = [];
  let changed = false;
  timeline.mockImplementation(async (_: RoleAddress, params: { cursor?: string; ifTag?: string }) => {
    requests.push(params);
    if (params.cursor === 'c1') return ok(page(changed ? 'updated' : 'middle', 'c2'));
    if (params.cursor === 'c2') return ok(page('oldest', 'c3'));
    const latest = { ...page('latest', 'c1'), historyTag: 'a' };
    if (!params.ifTag) return ok(latest);
    return ok(changed ? { ...latest, historyTag: 'b', entries: [row('new')], entryOrder: [0, -1] }
      : { ...latest, entries: [], unchanged: true });
  });
  await read();
  await desk.earlier('ceo');
  await desk.earlier('ceo');
  const retained = world().chat.timeline.entries;
  requests.length = 0;
  await read();
  await read();
  expect(requests).toEqual([{ ifTag: 'a' }, { ifTag: 'a' }]);
  expect(world().chat.timeline.entries).toBe(retained);
  expect(world().chat.timeline.position.nextCursor).toBe('c3');
  changed = true;
  await read();
  expect(requests.slice(2)).toEqual([{ ifTag: 'a' }, { cursor: 'c1' }, { cursor: 'c2' }]);
  expect(world().chat.timeline.entries.map(e => e.kind === 'message' && e.value.body)).toEqual(['oldest', 'updated', 'latest', 'new']);
});

it.each(['watermark', 'connectionGeneration'] as const)('drops the first-page tag when an older page changes %s', async field => {
  const { desk, timeline, world, read } = setup();
  const older = page('stale');
  older.position[field] = 2;
  timeline.mockResolvedValueOnce(ok({ ...page('head', 'cursor'), historyTag: 'a' }))
    .mockResolvedValueOnce(ok(older))
    .mockResolvedValueOnce(ok({ ...page('head', 'cursor'), historyTag: 'b' }))
    .mockResolvedValueOnce(ok(page('older')));
  await read();
  await desk.earlier('ceo');
  expect(world().chat.timeline.historyTag).toBeUndefined();
  await read();
  expect(timeline.mock.calls.map(call => call[1])).toEqual([{}, { cursor: 'cursor' }, {}, { cursor: 'cursor' }]);
  expect(world().chat.timeline.historyTag).toBe('b');
  expect(world().chat.timeline.entries.map(e => e.kind === 'message' && e.value.body)).toEqual(['older', 'head']);
});

it('ignores a refresh started before a page request lost access', async () => {
  const { desk, timeline, world, read, view } = setup();
  const refresh = Promise.withResolvers<unknown>();
  timeline.mockResolvedValueOnce(ok({ ...page('visible', 'cursor'), historyTag: 'a' }))
    .mockReturnValueOnce(refresh.promise)
    .mockResolvedValueOnce({ ok: false, error: { code: 'ACCESS_DENIED' } });
  await read();
  const delayed = read();
  await desk.earlier('ceo');
  refresh.resolve(ok({ ...page('revoked', 'cursor'), historyTag: 'b' }));
  await delayed;
  expect(view().error).toContain('无权');
  expect(world().chat.timeline.entries).toEqual([]);
});

it('publishes the new head while history is pending and ignores late history after revocation', async () => {
  const { desk, timeline, world, read } = setup();
  const delayed = Promise.withResolvers<unknown>();
  timeline.mockResolvedValueOnce(ok(page('old', 'cursor')))
    .mockResolvedValueOnce(ok(page('earlier')))
    .mockResolvedValueOnce(ok(page('arrived', 'cursor')))
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce({ ok: false, error: { code: 'ACCESS_DENIED' } });
  await read();
  await desk.earlier('ceo');
  const refresh = read();
  await Promise.resolve();
  expect(world().chat.timeline.entries).toMatchObject([{ value: { body: 'earlier' } }, { value: { body: 'arrived' } }]);
  expect(world().chat.timeline.historyTag).toBeUndefined();
  await read();
  delayed.resolve(ok(page('stale')));
  await refresh;
  expect(world().chat.timeline.entries).toEqual([]);
  expect(world().chat.error).toContain('无权');
});

it('coalesces pushes during a poll and never waits for a slow role status to start the next message read', async () => {
  const { desk, timeline, world, read } = setup();
  const first = Promise.withResolvers<unknown>();
  const status = Promise.withResolvers<void>();
  desk['readStatus'] = vi.fn(() => status.promise);
  desk['pull'] = RealDesk.prototype['pull'];
  timeline.mockReturnValueOnce(first.promise).mockResolvedValueOnce(ok(page('updated'))).mockResolvedValueOnce(ok(page('newest')));
  const poll = read();
  await Promise.all([desk['pull'](), desk['pull'](), desk['pull']()]);
  expect(timeline).toHaveBeenCalledTimes(1);
  first.resolve(ok(page('old')));
  await poll;
  expect(timeline).toHaveBeenCalledTimes(2);
  expect(world().chat.timeline.entries).toMatchObject([{ value: { body: 'updated' } }]);
  await desk['pull']();
  expect(world().chat.timeline.entries).toMatchObject([{ value: { body: 'newest' } }]);
  expect(desk['readStatus']).toHaveBeenCalledTimes(1);
  status.resolve();
});

it('allows a push to update the head during manual pagination and prepends only at the same boundary', async () => {
  const { desk, timeline, world, read } = setup();
  const older = Promise.withResolvers<unknown>();
  timeline.mockResolvedValueOnce(ok(page('old', 'cursor'))).mockReturnValueOnce(older.promise)
    .mockResolvedValueOnce(ok(page('new', 'cursor')));
  await read();
  const paging = desk.earlier('ceo');
  await read();
  expect(world().chat.timeline.entries).toMatchObject([{ value: { body: 'new' } }]);
  older.resolve(ok(page('older')));
  await paging;
  expect(world().chat.timeline.entries).toMatchObject([{ value: { body: 'older' } }, { value: { body: 'new' } }]);
});

it('ignores a retired subscription after switching away and back to the same role', async () => {
  const { desk, timeline, read } = setup();
  const follow = vi.fn(() => () => {});
  Object.assign(window.rawdeskMail, { follow });
  timeline.mockResolvedValue(ok(page('ready')));
  await read();
  desk.route.page = 'inbox';
  desk['watch']();
  desk.route.page = 'chat';
  desk['watch']();
  expect(follow).toHaveBeenCalledTimes(2);
  const refresh = vi.spyOn(desk as unknown as { refresh(): Promise<void> }, 'refresh');
  const callbacks = follow.mock.calls as unknown as [unknown, unknown, number, (update: unknown) => void][];
  const push = { messages: [], deliveries: [], roundsChanged: true, commitSequence: 10 };
  callbacks[0]![3](push);
  expect(refresh).not.toHaveBeenCalled();
  callbacks[1]![3](push);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('shows the current queue blocker under the incoming bubble in both interfaces and clears on recovery without extra delivery reads', async () => {
  const { timeline, read, render, query } = setup();
  const queued = { ...row('review'), status: 'received', deliveryState: 'queued',
    value: message('review', 'direct/review', '请复核', 'ceo', 'raw') };
  const reason = '工作目录不可用，请检查岗位设置。';
  timeline.mockResolvedValueOnce(ok({ ...page('mail'), historyTag: 'a', entries: [{ ...queued, reasonCode: 'workspaceUnavailable', reason }] }))
    .mockResolvedValueOnce(ok({ ...page('mail'), historyTag: 'b', entryOrder: [-1], entries: [queued] }))
    .mockResolvedValueOnce(ok({ ...page('mail'), entries: [{ ...queued, status: 'consumed', deliveryState: 'consumed' }] }));
  await read();
  for (const Page of [ChatPage, ProChatPage]) {
    const text = render(Page);
    expect(text).toContain('请复核' + reason);
    expect(text).not.toMatch(/排队中|未发送|重试/);
  }
  await read();
  for (const Page of [ChatPage, ProChatPage]) expect(render(Page)).toContain('请复核排队中');
  await read();
  for (const Page of [ChatPage, ProChatPage]) expect(render(Page)).not.toMatch(/工作目录不可用|排队中/);
  expect(query).not.toHaveBeenCalled();
});

it('retains the queued reason from the legacy delivery query only when timeline delivery evidence is absent', async () => {
  const { timeline, read, render, query } = setup();
  const pending = { ...row('legacy'), status: 'pending' };
  timeline.mockResolvedValueOnce(ok({ ...page('mail'), entries: [pending] }))
    .mockResolvedValueOnce(ok({ ...page('mail'), entries: [{ ...pending, deliveryState: 'queued' }] }));
  query.mockResolvedValueOnce(ok({ messages: [{ message: pending.value, state: 'queued', reasonCode: 'startFailed' }] }));
  await read();
  for (const Page of [ChatPage, ProChatPage]) expect(render(Page)).toContain('岗位启动失败');
  await read();
  for (const Page of [ChatPage, ProChatPage]) expect(render(Page)).not.toContain('岗位启动失败');
  expect(query).toHaveBeenCalledTimes(1);
});
