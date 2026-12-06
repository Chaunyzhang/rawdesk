import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { inboxHandlers, publishInboxChanges } from '@rawdesk/command-runtime/inbox-commands';
import type { InboxItem, InboxSnapshot, SystemMessagePage } from '@rawdesk/contracts/owner';
import { getValidator } from '@rawdesk/contracts/owner/validate';
import { clearAgentMissing } from '@rawdesk/owner-inbox/system-messages';
import { readCompanyView } from '../../../src/runtime/company-views.js';
import { put } from '../../../src/execution/wake.js';
import { business, company, editor, fixture, owner } from '../../stage-2/task-4/fixture.js';

function setup() {
  const f = fixture();
  const envelope = (method: string, params: Record<string, unknown> = {}) => ({
    protocolMajor: 1, commandId: method, target: company, method, params,
  });
  function read(method: string, params: Record<string, unknown> = {}, after?: number, trustedOwner = true) {
    return f.write(tx => readCompanyView(f.db, tx, { request: envelope(method, params), caller: owner,
      trustedOwner, ...(after === undefined ? {} : { after }) }));
  }
  const old = (itemId: string, kind: string, overrides?: Partial<InboxItem<'wire'>>): InboxItem<'wire'> => ({
    itemId, kind, sourceId: itemId, sourceRole: editor, conversationId: 'owner/editor', body: '原始记录',
    businessId: 'a', visibility: 'business', status: 'open', ...overrides,
  });
  const save = (items: InboxItem<'wire'>[]) => f.write(tx => {
    for (const item of items) put(tx, { domain: 'owner-inbox.item', id: item.itemId }, item);
  });
  return { ...f, read, old, save, envelope };
}

it('projects legacy rows through separate feeds, including private messages and reminder clearance at the next watermark', () => {
  const f = setup();
  try {
    const id = JSON.stringify(['execution.accountMissing', 'a', editor.roleId]);
    const forms = ['approval', 'question', 'material', 'decision', 'execution.formPending'];
    f.save([...forms.map(kind => f.old('agent/' + kind, kind)), f.old(id, 'execution.accountMissing'),
      f.old('["runtime.buildFailed","update"]', 'runtime.failed', { body: '更新 build-1 的构建失败' }),
      f.old('private', 'execution.VENDOR_ERROR', { visibility: 'owner', body: '厂商回报：服务离线' }),
      f.old('org', 'organization.changed', { status: 'resolved' })]);
    const page = f.read('system.messages') as SystemMessagePage;
    expect(getValidator('#/definitions/SystemMessagePage')(page)).toBe(true);
    expect(page.messages).toHaveLength(4);
    expect(page.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: id, state: 'active', category: 'reminder', body: 'editor 还没连上 Agent，暂时不能开始工作。' }),
      expect.objectContaining({ kind: 'runtime.buildFailed', category: 'error', body: 'RawDesk 新版本没能构建成功，当前版本继续运行。' }),
      expect.objectContaining({ kind: 'organization.changed', category: 'notification', details: expect.objectContaining({ handled: true }) }),
    ]));
    const publicPage = f.read('system.messages', {}, undefined, false) as SystemMessagePage;
    expect(publicPage.messages.map(message => message.itemId)).not.toContain('private');
    const cards = f.read('inbox.list') as InboxSnapshot<'wire'>;
    expect(cards.items.map(item => item.kind).sort()).toEqual(forms.sort());
    f.write(tx => tx.apply({ rows: clearAgentMissing(tx, editor, business('a')) }));
    const after = page.position.watermark;
    const delta = f.read('system.subscribe', { afterSequence: after }, after) as SystemMessagePage;
    expect(delta.messages).toHaveLength(1);
    expect(delta.messages[0]).toMatchObject({ itemId: id, state: 'cleared', updatedAtMs: expect.any(Number) });
    expect(delta.messages[0]!.updatedAtMs).toBeGreaterThanOrEqual(delta.messages[0]!.createdAtMs);
    expect(f.read('inbox.subscribe', { afterSequence: after }, after)).toMatchObject({ items: [] });
  } finally { f.db.close(); }
});

it('publishes a wake only after an internal reminder commit and its recovery are visible to readers', () => {
  const f = setup();
  try {
    const kind = 'execution.accountMissing';
    const id = JSON.stringify([kind, 'a', editor.roleId]);
    const seen: string[] = [];
    const changed = f.db.prepare("SELECT 1 FROM current_rows WHERE domain='owner-inbox.item' AND commit_sequence=?");
    const writer = publishInboxChanges(f.writer, sequence => !!changed.get(sequence), sequence => {
      const page = f.read('system.subscribe', { afterSequence: sequence - 1 }, sequence - 1) as SystemMessagePage;
      seen.push(page.messages[0]!.state!);
    });
    const post = (rollback: boolean) => writer.commit(f.envelope('prepare'), owner, tx => {
      put(tx, { domain: 'owner-inbox.item', id }, f.old(id, kind));
      if (rollback) throw Error('discard this wake');
      return { commandId: 'prepare', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    expect(() => post(true)).toThrow('discard this wake');
    expect(seen).toEqual([]);
    post(false);
    writer.commit(f.envelope('recover'), owner, tx => {
      tx.apply({ rows: clearAgentMissing(tx, editor, business('a')) });
      return { commandId: 'recover', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    expect(seen).toEqual(['active', 'cleared']);
  } finally { f.db.close(); }
});

it('continues a page inside one commit and sends a concurrent change from the original watermark', () => {
  const f = setup();
  try {
    f.save(Array.from({ length: 101 }, (_, i) => f.old('notice/' + String(i).padStart(3, '0'), 'runtime.failed')));
    const first = f.read('system.messages') as SystemMessagePage;
    expect(first.messages).toHaveLength(100);
    expect(first.position.complete).toBe(false);
    f.save([f.old('new-notice', 'runtime.failed')]);
    const last = f.read('system.messages', { cursor: first.position.nextCursor }) as SystemMessagePage;
    expect(last.messages.map(message => message.itemId)).toEqual(['notice/100']);
    expect(last.position).toMatchObject({ complete: true, watermark: first.position.watermark });
    expect(() => f.read('system.messages', { cursor: first.position.nextCursor, businessId: 'other' })).toThrow();
    const delta = f.read('system.subscribe', { afterSequence: first.position.watermark }, first.position.watermark) as SystemMessagePage;
    expect(delta.messages.map(message => message.itemId)).toEqual(['new-notice']);
  } finally { f.db.close(); }
});

it('applies two settings changes with freshly read versions and rejects a stale version', () => {
  const f = setup();
  try {
    const handler = inboxHandlers({ trustedOwner: () => true, canReadSource: () => true })['notifications.configure'];
    const read = () => f.read('notifications.status') as { version: number };
    const configure = (id: string, version: number, sound: boolean) => execute(f.writer, {
      ...f.envelope('notifications.configure', { enabled: true, sound }), commandId: id, expectedVersion: version,
    }, owner, handler);
    const first = read().version;
    expect(first).toBe(0);
    expect(configure('first', first, false)).toMatchObject({ status: 'applied', result: { version: 1 } });
    expect(configure('second', read().version, true)).toMatchObject({ status: 'applied', result: { version: 2 } });
    expect(configure('stale', 1, false)).toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'expectedVersion' } });
    expect(read()).toEqual({ version: 2, settings: { enabled: true, sound: true } });
  } finally { f.db.close(); }
});
