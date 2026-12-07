import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkSessionWrite, issueSessionToken } from '@rawdesk/command-runtime/session-caller';
import { platformLayout, type CreateWorldRequest, type WorldAddress } from '@rawdesk/contracts/base';
import type { InboxSnapshot, InboxUpdate, SystemMessagePage, SystemMessageUpdate } from '@rawdesk/contracts/owner';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
import { worldAddressFor } from '@rawdesk/organization/preset';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { mailHandlers } from '../../src/runtime/mail-routes.js';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';

async function nextWithin<T>(iter: AsyncIterator<T>, label: string, timeoutMs = 5000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      iter.next(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(label + ' timed out')), timeoutMs);
      }),
    ]);
    if (result.done) throw Error(label + ' ended unexpectedly');
    return result.value;
  } finally { clearTimeout(timer); }
}

it('serves default queries, concise org summaries with revisions, deduped inbox wakeups and catch-up over the live engine', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-3f08-views-'));
  const instance = { deviceId: 'local', instanceId: basename(root) };
  const endpoint = { instanceRoot: root, instanceId: instance.instanceId };
  const launch = 'slice-3f-08';
  const presets = fileURLToPath(new URL('../../../../presets', import.meta.url));
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const createCmd: CreateWorldRequest = {
    protocolMajor: 1, commandId: 'seed-world', method: 'organization.create',
    target: instance, params: { presetId: 'default', workspace },
  };
  const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const world: WorldAddress = worldAddressFor(createCmd, owner);
  const pmRole = { ...world, roleId: 'pm' };
  const dbPath = platformLayout().worldDatabase(root, world.worldId);
  mkdirSync(dirname(dbPath), { recursive: true });

  // Seed initial world and one live role session token before starting the engine process.
  const seeded = openWorldDatabase({ world, path: dbPath });
  let pmSecret = '';
  try {
    const writer = worldTransactions(seeded, world, checkSessionWrite);
    const mail = mailHandlers(presets, world, dirname(dbPath));
    expect(execute(writer, createCmd, owner, mail('organization.create')).status).toBe('applied');
    const token = issueSessionToken({
      role: pmRole, execution: instance, sessionId: 'pm-sess', occupancyGeneration: 1,
      scope: 'world', worldId: world.worldId, tree: { treeId: 'pm-tree', launchId: 'l1', treeGeneration: 1 },
    });
    pmSecret = token.secret;
    writer.commit({ ...createCmd, commandId: 'seed-token' }, owner, tx => {
      tx.apply(token.changes);
      return { commandId: 'seed-token', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
  } finally { seeded.close(); }

  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
  const child = fork(new URL('../../target/src/main.js', import.meta.url), ['--instance=' + instance.instanceId],
    { cwd: root, execArgv: [], env: testEnvironment(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });

  try {
    const started = once(child, 'message');
    child.send({
      instance, endpoint, launch, buildId: basename(root), previous: [], presets,
      build: { buildId: '3f08', artifactDigest: '1'.repeat(64) },
    });
    await Promise.race([started, closed.then(() => { throw Error(stderr || 'Engine exited before registration'); })]);

    const client = engineAt(endpoint, launch);
    const req = <M extends string>(method: M, params: Record<string, unknown>, target: Record<string, unknown> = world, extra: Record<string, unknown> = {}) =>
      ({ protocolMajor: 1 as const, commandId: randomUUID(), method, target, params, ...extra });

    // No-arg default queries work cleanly on the running multi-thread Engine.
    expect(await client.query(req('organization.read', {}, instance) as Parameters<typeof client.query>[0])).toMatchObject({
      worlds: [expect.objectContaining({ world })],
    });
    expect((await client.query(req('inbox.list', {}) as Parameters<typeof client.query>[0])).items).toEqual([]);
    const initialSys = await client.query(req('system.messages', {}) as Parameters<typeof client.query>[0]) as SystemMessagePage;
    expect(initialSys.messages).toMatchObject([
      { kind: 'organization.changed', body: expect.stringContaining('老板创建了世界'), details: { revisions: expect.any(Array) } },
    ]);

    const inboxSub = client.subscribe(req('inbox.subscribe', { afterSequence: 0 }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
    const sysSub = client.subscribe(req('system.subscribe', { afterSequence: initialSys.position.watermark }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
    try {
      // U04a / U04b / U22: update settings with huge prompt, verify concise summary + full revision read + live wakeup.
      const largePrompt = '详尽职责-' + 'p'.repeat(1200);
      const pmSubject = { kind: 'role' as const, id: 'pm' };
      const revisionsBefore = await client.query(req('revisions.list', { subject: pmSubject }) as Parameters<typeof client.query>[0]) as {
        revisions: { version: number }[];
      };
      const settingsVersion = revisionsBefore.revisions[0]?.version ?? 1;
      const reviseReceipt = await client.command(req('organization.reviseSettings',
        { subject: pmSubject, settings: { prompt: largePrompt } }, world, { expectedVersion: settingsVersion }) as Parameters<typeof client.command>[0]);
      expect(reviseReceipt).toMatchObject({ status: 'applied', result: { version: settingsVersion + 1 } });
      const noticeItemId = String((reviseReceipt as { result: { itemId: string } }).result.itemId);

      const sysNotice = await nextWithin(sysSub as AsyncIterator<SystemMessageUpdate>, 'system.subscribe organization.changed');
      expect(sysNotice.messages).toContainEqual(expect.objectContaining({ itemId: noticeItemId, kind: 'organization.changed' }));
      const noticeBody = sysNotice.messages.find(m => m.itemId === noticeItemId)!.body;
      expect(noticeBody).not.toContain(largePrompt);
      expect(noticeBody.length).toBeLessThan(160);

      // Full body lives in the revision record referenced by the change.
      expect(await client.query(req('revisions.read', { subject: pmSubject, version: settingsVersion + 1 }) as Parameters<typeof client.query>[0])).toMatchObject({
        state: { settings: { prompt: largePrompt } },
      });

      // U18 default node creation ("Skill实验室").
      const createLab = await client.command(req('organization.create', {
        kind: 'node', id: 'lab', displayName: 'Skill实验室',
        executionScope: { scope: 'business', worldId: world.worldId, businessId: 'lab' },
      }, world, { expectedVersion: 0 }) as Parameters<typeof client.command>[0]);
      expect(createLab).toMatchObject({ status: 'applied', result: { kind: 'node', id: 'lab', version: 1 } });

      // Gi10: an owner-authored question directly via client.command must not appear as an agentCard in owner inbox.
      const ownerAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
      await client.command(req('inbox.ask', {
        itemId: 'owner-echo', conversationId: 'owner/pm', messageId: 'owner-ask-msg',
        body: '老板自己发的提问不进收件箱', recipient: ownerAuthor,
      }, pmRole) as Parameters<typeof client.command>[0]);
      expect((await client.query(req('inbox.list', {}) as Parameters<typeof client.query>[0])).items).toEqual([]);

      // U10: PM raising an inbox question via session.command wakes inbox.subscribe immediately on commit watermark.
      const pmAskCmdId = randomUUID();
      const pmAsk = await client.command({
        protocolMajor: 1, commandId: pmAskCmdId, method: 'session.command', target: pmRole,
        params: {
          secret: pmSecret,
          command: {
            protocolMajor: 1, commandId: pmAskCmdId, method: 'inbox.ask', target: pmRole,
            params: {
              itemId: 'ask-pm-1', conversationId: 'owner/pm', messageId: 'ask-msg-1',
              body: '请老板确认方案', recipient: ownerAuthor,
            },
          },
        },
      } as Parameters<typeof client.command>[0]);
      expect(pmAsk).toMatchObject({ status: 'applied' });

      const inboxAlert = await nextWithin(inboxSub as AsyncIterator<InboxUpdate<'wire'>>, 'inbox.subscribe pm ask');
      expect(inboxAlert.items).toContainEqual(expect.objectContaining({ itemId: 'ask-pm-1', status: 'open' }));

      // U05: default no-arg inbox.list + inbox.read carry positive millisecond timestamps.
      const inboxPage = await client.query(req('inbox.list', {}) as Parameters<typeof client.query>[0]) as InboxSnapshot<'wire'>;
      const askedItem = inboxPage.items.find(i => i.itemId === 'ask-pm-1')!;
      expect(askedItem.createdAtMs).toBeGreaterThan(0);
      expect(await client.query(req('inbox.read', { itemId: 'ask-pm-1' }) as Parameters<typeof client.query>[0])).toMatchObject({
        itemId: 'ask-pm-1', body: '请老板确认方案', status: 'open',
      });

      // U09: group conversation open + send + read default & timestamp.
      const ceoAuthor = { ...world, kind: 'role', subjectId: 'ceo' };
      const pmAuthor = { ...world, kind: 'role', subjectId: 'pm' };
      await client.command(req('conversation.open', {
        conversationId: 'team-sync', members: [ownerAuthor, ceoAuthor, pmAuthor],
      }) as Parameters<typeof client.command>[0]);
      await client.command(req('conversation.send', {
        conversationId: 'team-sync', kind: 'post', mentions: [pmRole],
        messageId: 'group-1', body: '同步群消息',
      }) as Parameters<typeof client.command>[0]);
      expect(await client.query(req('conversation.list', {}) as Parameters<typeof client.query>[0])).toMatchObject({
        items: expect.arrayContaining([expect.objectContaining({
          conversationId: 'team-sync', createdAtMs: expect.any(Number), lastMessageAtMs: expect.any(Number),
        })]),
      });
      expect(await client.query(req('conversation.read', { conversationId: 'team-sync', includeRoundActivity: true }, pmRole) as Parameters<typeof client.query>[0])).toMatchObject({
        messages: [expect.objectContaining({ messageId: 'group-1', body: '同步群消息' })],
      });

      const inboxBeforeReconnectWatermark = inboxPage.position.watermark;
      const catchUpWatermark = Math.max(sysNotice.commitSequence, inboxBeforeReconnectWatermark);
      await sysSub.return?.();
      await inboxSub.return?.();

      // Commit both an inbox reply resolution and another system revision while disconnected, then reconnect from previous watermarks.
      const sysBeforeReconnect = await client.query(req('system.messages', {}) as Parameters<typeof client.query>[0]) as SystemMessagePage;
      await client.command(req('inbox.reply', {
        kind: 'answer', itemId: 'ask-pm-1', messageId: 'ans-msg-1',
        causeKind: 'message', causeId: 'ask-msg-1', body: '同意执行',
      }, world, { expectedVersion: askedItem.version }) as Parameters<typeof client.command>[0]);
      await client.command(req('organization.reviseSettings',
        { subject: pmSubject, settings: { prompt: '恢复正常' } }, world, { expectedVersion: settingsVersion + 1 }) as Parameters<typeof client.command>[0]);

      const reconnectedSys = client.subscribe(req('system.subscribe', {
        afterSequence: sysBeforeReconnect.position.watermark,
      }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
      const reconnectedInbox = client.subscribe(req('inbox.subscribe', {
        afterSequence: inboxBeforeReconnectWatermark,
      }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
      try {
        const catchUp = await nextWithin(reconnectedSys as AsyncIterator<SystemMessageUpdate>, 'reconnected system.subscribe');
        expect(catchUp.messages).toHaveLength(1);
        expect(catchUp.messages[0]!.itemId).not.toBe(noticeItemId);
        expect(catchUp.commitSequence).toBeGreaterThan(catchUpWatermark);

        const inboxCatchUp = await nextWithin(reconnectedInbox as AsyncIterator<InboxUpdate<'wire'>>, 'reconnected inbox.subscribe');
        expect(inboxCatchUp.items).toContainEqual(expect.objectContaining({
          itemId: 'ask-pm-1', status: 'resolved', updatedAtMs: expect.any(Number),
        }));
      } finally {
        await reconnectedInbox.return?.();
        await reconnectedSys.return?.();
      }

      // Exercise activity.query & activity.subscribe start/close cleanly on the live Engine.
      const act = await client.query(req('activity.query', { roleId: 'pm' }) as Parameters<typeof client.query>[0]);
      expect(act).toMatchObject({ position: { watermark: expect.any(Number) } });
      const actSub = client.subscribe(req('activity.subscribe', {
        roleId: 'pm', afterSequence: 0,
      }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
      await actSub.return?.();
    } finally {
      await inboxSub.return?.();
      await sysSub.return?.();
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    rmSync(socketDirectory(endpoint), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
