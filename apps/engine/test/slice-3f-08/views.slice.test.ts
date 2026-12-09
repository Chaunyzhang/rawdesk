import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkSessionWrite, issueSessionToken } from '@rawdesk/command-runtime/session-caller';
import { platformLayout, type ActivityEvent, type ActivityUpdate, type CreateWorldRequest, type WorldAddress } from '@rawdesk/contracts/base';
import type { CreatedOrganization } from '@rawdesk/contracts/base';
import type { RoleAvatarImage, RoleAvatarRef } from '@rawdesk/contracts/organization';
import type { InboxSnapshot, InboxUpdate, SystemMessagePage, SystemMessageUpdate } from '@rawdesk/contracts/owner';
import { engineAt, socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { mailHandlers } from '../../src/runtime/mail-routes.js';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAF0lEQVR4nGP4w8BAEiJN9aiGUQ1DSgMA9a78AVcOhtgAAAAASUVORK5CYII=';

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

async function bootEngine(
  root: string,
  instance: { deviceId: string; instanceId: string },
  endpoint: LocalEndpoint,
  launch: string,
  presets: string,
  previous: { world: WorldAddress; build: { buildId: string; artifactDigest: string }; engineLaunchId: string; writerEpoch: number }[] = [],
) {
  const child: ChildProcess = fork(new URL('../../target/src/main.js', import.meta.url), ['--instance=' + instance.instanceId],
    { cwd: root, execArgv: [], env: testEnvironment({ RAWDESK_EXECUTION_LINK: '3f08-link' }), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const started = once(child, 'message');
  child.send({
    instance, endpoint, launch, buildId: basename(root), previous, presets,
    build: { buildId: '3f08', artifactDigest: '1'.repeat(64) },
  });
  await Promise.race([started, closed.then(() => { throw Error(stderr || 'Engine exited before registration'); })]);
  return {
    client: engineAt(endpoint, launch),
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    },
  };
}

it('serves default queries, concise org summaries with revisions, avatars, notifications, group members, activity subscriptions and catch-up across an engine restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-3f08-views-'));
  const instance = { deviceId: 'local', instanceId: basename(root) };
  const endpoint = { instanceRoot: root, instanceId: instance.instanceId };
  const presets = '';
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const createCmd: CreateWorldRequest = {
    protocolMajor: 1, commandId: 'seed-world', method: 'organization.create',
    target: instance, params: { workspace },
  };
  const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const world: WorldAddress = worldAddressFor(createCmd, owner);
  const applyRequestId = '3f08-company-like';
  const ids = companyLikeIds(world.worldId, applyRequestId);
  const pmId = ids.coordinatorId;
  const workerId = ids.executorId;
  const pmRole = { ...world, roleId: pmId };
  const dbPath = platformLayout().worldDatabase(root, world.worldId);
  mkdirSync(dirname(dbPath), { recursive: true });

  // Seed initial world and one live role session token before starting the first engine process.
  const seeded = openWorldDatabase({ world, path: dbPath });
  let pmSecret = '';
  try {
    const writer = worldTransactions(seeded, world, checkSessionWrite);
    const mail = mailHandlers(undefined, world, dirname(dbPath));
    expect(execute(writer, createCmd, owner, mail('organization.create')).status).toBe('applied');
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'seed-apply', method: 'organization.apply', target: world,
      params: { requestId: applyRequestId, steps: companyLikeApplySteps() },
    }, owner, mail('organization.apply')).status).toBe('applied');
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
  const req = <M extends string>(method: M, params: Record<string, unknown>, target: Record<string, unknown> = world, extra: Record<string, unknown> = {}) =>
    ({ protocolMajor: 1 as const, commandId: randomUUID(), method, target, params, ...extra });

  let firstEngine: Awaited<ReturnType<typeof bootEngine>> | undefined;
  let secondEngine: Awaited<ReturnType<typeof bootEngine>> | undefined;
  try {
    // ── Phase 1: First Engine launch ────────────────────────────────────────────
    firstEngine = await bootEngine(root, instance, endpoint, 'slice-3f-08-a', presets);
    const client = firstEngine.client;

    const roster = await client.query(req('organization.read', {}, instance) as Parameters<typeof client.query>[0]) as {
      worlds: CreatedOrganization[];
    };
    expect(roster.worlds[0]).toMatchObject({ world });
    expect((await client.query(req('inbox.list', {}) as Parameters<typeof client.query>[0])).items).toEqual([]);
    const initialSys = await client.query(req('system.messages', {}) as Parameters<typeof client.query>[0]) as SystemMessagePage;
    expect(initialSys.messages).toMatchObject([
      { kind: 'organization.changed', body: expect.stringContaining('老板创建了世界'), details: { revisions: expect.any(Array) } },
      { kind: 'organization.changed', body: expect.stringContaining('老板新增了组织'), details: { revisions: expect.any(Array) } },
    ]);

    // U07d: read notification version, reject stale version, configure at freshly read version.
    const notifInitial = await client.query(req('notifications.status', {}) as Parameters<typeof client.query>[0]) as {
      settings: { enabled: boolean; sound: boolean }; version: number;
    };
    expect(notifInitial).toEqual({ settings: { enabled: false, sound: false }, version: 0 });
    await expect(client.command(req('notifications.configure', { enabled: true, sound: false }, world, { expectedVersion: 9 }) as Parameters<typeof client.command>[0]))
      .rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(await client.command(req('notifications.configure', { enabled: true, sound: false }, world, { expectedVersion: notifInitial.version }) as Parameters<typeof client.command>[0]))
      .toMatchObject({ status: 'applied', result: { version: 1, settings: { enabled: true, sound: false } } });

    const inboxSub = client.subscribe(req('inbox.subscribe', { afterSequence: 0 }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
    const sysSub = client.subscribe(req('system.subscribe', { afterSequence: 0 }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
    let noticeItemId = '';
    let largePrompt = '';
    let settingsVersion = 1;
    let askedVersion = 1;
    let recordedCreatedAtMs = 0;
    let avatarRef: RoleAvatarRef | undefined;
    let beforeRestartSysWatermark = 0;
    let beforeRestartInboxWatermark = 0;

    try {
      // Prime system.subscribe by consuming the seeded initial notice so it is parked on live wakeups before writes.
      const initialSysLive = await nextWithin(sysSub as AsyncIterator<SystemMessageUpdate>, 'system.subscribe initial');
      expect(initialSysLive.messages).toMatchObject([
        { kind: 'organization.changed', body: expect.stringContaining('老板创建了世界') },
        { kind: 'organization.changed', body: expect.stringContaining('老板新增了组织') },
      ]);
      const pendingInboxAlert = nextWithin(inboxSub as AsyncIterator<InboxUpdate>, 'inbox.subscribe pm ask');
      void pendingInboxAlert.catch(() => {});

      // U08 + U04a/b/U22: upload role avatar and revise large settings prompt.
      const pmSubject = { kind: 'role' as const, id: pmId };
      const pmObj = roster.worlds[0]!.structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === pmId)!;
      const avatarUpdate = await client.command(req('organization.update', {
        subject: pmSubject, changes: { displayName: 'PM-更新' }, avatar: { bytesBase64: png },
      }, world, { expectedVersion: pmObj.version }) as Parameters<typeof client.command>[0]) as {
        status: string; result: { version: number; itemId: string; avatar?: RoleAvatarRef };
      };
      expect(avatarUpdate).toMatchObject({ status: 'applied', result: { version: pmObj.version + 1 } });
      const rosterAfterAvatar = await client.query(req('organization.read', {}, instance) as Parameters<typeof client.query>[0]) as {
        worlds: CreatedOrganization[];
      };
      const pmAfterAvatar = rosterAfterAvatar.worlds[0]!.structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === pmId)!;
      avatarRef = pmAfterAvatar.avatar;
      expect(avatarRef).toMatchObject({ mediaType: 'image/png' });

      largePrompt = '详尽职责-' + 'p'.repeat(1200);
      settingsVersion = pmAfterAvatar.version;
      const reviseReceipt = await client.command(req('organization.reviseSettings',
        { subject: pmSubject, settings: { prompt: largePrompt } }, world, { expectedVersion: settingsVersion }) as Parameters<typeof client.command>[0]);
      expect(reviseReceipt).toMatchObject({ status: 'applied', result: { version: settingsVersion + 1 } });
      noticeItemId = String((reviseReceipt as { result: { itemId: string } }).result.itemId);

      // Consume system notifications until our largePrompt summary arrives and verify conciseness + revision reference.
      let sysNoticeBody = '';
      for (let step = 0; step < 3; step++) {
        const update = await nextWithin(sysSub as AsyncIterator<SystemMessageUpdate>, 'system.subscribe notice ' + step);
        const found = update.messages.find(m => m.itemId === noticeItemId);
        if (found) { sysNoticeBody = found.body; break; }
      }
      expect(sysNoticeBody).not.toBe('');
      expect(sysNoticeBody).not.toContain(largePrompt);
      expect(sysNoticeBody.length).toBeLessThan(160);
      expect(await client.query(req('revisions.read', { subject: pmSubject, version: settingsVersion + 1 }) as Parameters<typeof client.query>[0])).toMatchObject({
        state: { settings: { prompt: largePrompt } },
      });

      // U18 default node creation ("Skill实验室"). Consume its system notice so beforeRestartSysWatermark sits after 'lab'.
      expect(await client.command(req('organization.create', {
        kind: 'node', id: 'lab', carriesBudget: true, carriesCredentials: true, displayName: 'Skill实验室',
        executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'lab' },
      }, world, { expectedVersion: 0 }) as Parameters<typeof client.command>[0])).toMatchObject({ status: 'applied', result: { kind: 'node', id: 'lab', version: 1 } });
      const labSysUpdate = await nextWithin(sysSub as AsyncIterator<SystemMessageUpdate>, 'system.subscribe lab');
      expect(labSysUpdate.messages.some(m => m.kind === 'organization.changed' && m.body.includes('Skill实验室'))).toBe(true);
      beforeRestartSysWatermark = labSysUpdate.commitSequence;

      // Gi10: owner-authored inbox.ask directly via client.command must not appear as an agentCard.
      const ownerAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
      await client.command(req('inbox.ask', {
        itemId: 'owner-echo', conversationId: 'owner/' + pmId, messageId: 'owner-ask-msg',
        body: '老板自己发的提问不进收件箱', recipient: ownerAuthor,
      }, pmRole) as Parameters<typeof client.command>[0]);
      expect((await client.query(req('inbox.list', {}) as Parameters<typeof client.query>[0])).items).toEqual([]);

      // U10 + U05: PM raises question via session.command -> wakes inbox.subscribe and persists createdAtMs.
      const pmAskCmdId = randomUUID();
      expect(await client.command({
        protocolMajor: 1, commandId: pmAskCmdId, method: 'session.command', target: pmRole,
        params: {
          secret: pmSecret,
          command: {
            protocolMajor: 1, commandId: pmAskCmdId, method: 'inbox.ask', target: pmRole,
            params: {
              itemId: 'ask-pm-1', conversationId: 'owner/' + pmId, messageId: 'ask-msg-1',
              body: '请老板确认方案', recipient: ownerAuthor,
            },
          },
        },
      } as Parameters<typeof client.command>[0])).toMatchObject({ status: 'applied' });

      const inboxAlert = await pendingInboxAlert;
      expect(inboxAlert.items).toContainEqual(expect.objectContaining({ itemId: 'ask-pm-1', status: 'open' }));
      const inboxPage = await client.query(req('inbox.list', {}) as Parameters<typeof client.query>[0]) as InboxSnapshot;
      const askedItem = inboxPage.items.find(i => i.itemId === 'ask-pm-1')!;
      recordedCreatedAtMs = askedItem.createdAtMs!;
      askedVersion = askedItem.version!;
      beforeRestartInboxWatermark = inboxPage.position.watermark;
      expect(recordedCreatedAtMs).toBeGreaterThan(0);

      // U09: create group conversation and post initial message before restart.
      const rawAuthor = { ...world, kind: 'role', subjectId: BUILTIN_RAW_ROLE_ID };
      const pmAuthor = { ...world, kind: 'role', subjectId: pmId };
      await client.command(req('conversation.open', {
        conversationId: 'team-sync', members: [ownerAuthor, rawAuthor, pmAuthor],
      }) as Parameters<typeof client.command>[0]);
      await client.command(req('conversation.send', {
        conversationId: 'team-sync', kind: 'post', mentions: [pmRole],
        messageId: 'group-1', body: '同步群消息',
      }) as Parameters<typeof client.command>[0]);
      expect(await client.query(req('conversation.read', { conversationId: 'team-sync', includeRoundActivity: true }, pmRole) as Parameters<typeof client.query>[0])).toMatchObject({
        entries: [expect.objectContaining({ kind: 'message', value: expect.objectContaining({ messageId: 'group-1', body: '同步群消息' }) })],
      });
    } finally {
      await inboxSub.return?.();
      await sysSub.return?.();
    }

    // Stop first Engine cleanly and restart a fresh Engine process on the SAME root!
    await firstEngine.stop();
    firstEngine = undefined;

    // ── Phase 2: Restarted Engine on SAME root ──────────────────────────────────
    secondEngine = await bootEngine(root, instance, endpoint, 'slice-3f-08-b', presets, [
      { world, build: { buildId: '3f08', artifactDigest: '1'.repeat(64) }, engineLaunchId: 'slice-3f-08-a', writerEpoch: 1 },
    ]);
    const client2 = secondEngine.client;

    // U05 + U04b + U07d: restart preserves open todo createdAtMs and notification settings version.
    const inboxAfterRestart = await client2.query(req('inbox.list', {}) as Parameters<typeof client2.query>[0]) as InboxSnapshot;
    const reloadedItem = inboxAfterRestart.items.find(i => i.itemId === 'ask-pm-1')!;
    expect(reloadedItem).toMatchObject({ itemId: 'ask-pm-1', status: 'open', createdAtMs: recordedCreatedAtMs });
    expect(await client2.query(req('notifications.status', {}) as Parameters<typeof client2.query>[0])).toEqual({
      settings: { enabled: true, sound: false }, version: 1,
    });

    // U08: read back uploaded role avatar bytes by persisted ref after restart.
    const roster2 = await client2.query(req('organization.read', {}, instance) as Parameters<typeof client2.query>[0]) as {
      worlds: CreatedOrganization[];
    };
    const pmAfter = roster2.worlds[0]!.structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === pmId)!;
    expect(pmAfter.avatar).toEqual(avatarRef);
    const avatarImage = await client2.query(req('organization.readAvatar', { ref: pmAfter.avatar! }) as Parameters<typeof client2.query>[0]) as RoleAvatarImage;
    expect(avatarImage.bytesBase64).toBe(png);

    // U09: inspect conversation.members after restart and add/remove members at public version.
    const ownerAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
    const rawAuthor = { ...world, kind: 'role', subjectId: BUILTIN_RAW_ROLE_ID };
    const pmAuthor = { ...world, kind: 'role', subjectId: pmId };
    const workerAuthor = { ...world, kind: 'role', subjectId: workerId };
    const membersBefore = await client2.query(req('conversation.members', { conversationId: 'team-sync' }) as Parameters<typeof client2.query>[0]) as {
      memberVersion: number; members: unknown[];
    };
    expect(membersBefore.memberVersion).toBe(1);
    expect(membersBefore.members).toHaveLength(3);
    // Reject stale memberVersion then remove PM and add Worker across sequential public versions.
    await expect(client2.command(req('conversation.setMembers', {
      conversationId: 'team-sync', members: [ownerAuthor, rawAuthor],
    }, world, { expectedVersion: 9 }) as Parameters<typeof client2.command>[0])).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(await client2.command(req('conversation.setMembers', {
      conversationId: 'team-sync', members: [ownerAuthor, rawAuthor],
    }, world, { expectedVersion: membersBefore.memberVersion }) as Parameters<typeof client2.command>[0]))
      .toMatchObject({ status: 'applied', result: { memberVersion: 2 } });
    expect(await client2.command(req('conversation.setMembers', {
      conversationId: 'team-sync', members: [ownerAuthor, rawAuthor, pmAuthor, workerAuthor],
    }, world, { expectedVersion: 2 }) as Parameters<typeof client2.command>[0]))
      .toMatchObject({ status: 'applied', result: { memberVersion: 3 } });
    expect(await client2.query(req('conversation.members', { conversationId: 'team-sync' }) as Parameters<typeof client2.query>[0])).toMatchObject({
      memberVersion: 3, members: expect.arrayContaining([workerAuthor, pmAuthor]),
    });

    // U15 + U04b + U10: subscribe activity.subscribe & inbox/system after restart, prime each before writes
    // so live wakeups are exercised, then disconnect & catch up by watermark.
    const actBefore = await client2.query(req('activity.query', { roleId: pmId }) as Parameters<typeof client2.query>[0]) as {
      position: { watermark: number };
    };
    const actSub = client2.subscribe(req('activity.subscribe', {
      roleId: pmId, after: { commitSequence: Math.max(0, actBefore.position.watermark - 1), atCommitEnd: true },
    }) as Parameters<typeof client2.subscribe>[0])[Symbol.asyncIterator]();
    const reconnectedSys = client2.subscribe(req('system.subscribe', {
      afterSequence: Math.max(0, beforeRestartSysWatermark - 1),
    }) as Parameters<typeof client2.subscribe>[0])[Symbol.asyncIterator]();
    const reconnectedInbox = client2.subscribe(req('inbox.subscribe', {
      afterSequence: Math.max(0, beforeRestartInboxWatermark - 1),
    }) as Parameters<typeof client2.subscribe>[0])[Symbol.asyncIterator]();
    try {
      for (;;) {
        const primed = await nextWithin(actSub as AsyncIterator<ActivityUpdate>, 'activity.subscribe primed');
        if (primed.caughtUp) {
          expect(primed.through.commitSequence).toBeGreaterThanOrEqual(actBefore.position.watermark);
          break;
        }
      }
      const primedInbox = await nextWithin(reconnectedInbox as AsyncIterator<InboxUpdate>, 'restarted inbox.subscribe primed');
      expect(primedInbox.items).toContainEqual(expect.objectContaining({ itemId: 'ask-pm-1', status: 'open' }));
      const primedSys = await nextWithin(reconnectedSys as AsyncIterator<SystemMessageUpdate>, 'restarted system.subscribe primed');
      expect(primedSys.messages.some(m => m.body.includes('Skill实验室'))).toBe(true);
      expect(primedSys.messages.some(m => m.itemId === noticeItemId)).toBe(false);

      const pendingActEvent = nextWithin(actSub as AsyncIterator<ActivityUpdate>, 'live activity.subscribe wakeup');
      const pendingInboxLive = nextWithin(reconnectedInbox as AsyncIterator<InboxUpdate>, 'restarted inbox.subscribe');
      const pendingSysLive = nextWithin(reconnectedSys as AsyncIterator<SystemMessageUpdate>, 'restarted system.subscribe');
      void pendingActEvent.catch(() => {});
      void pendingInboxLive.catch(() => {});
      void pendingSysLive.catch(() => {});

      const replyReceipt = await client2.command(req('inbox.reply', {
        kind: 'answer', itemId: 'ask-pm-1', messageId: 'ans-msg-1',
        causeKind: 'message', causeId: 'ask-msg-1', body: '同意执行',
      }, world, { expectedVersion: askedVersion }) as Parameters<typeof client2.command>[0]) as { commitSequence: number };
      expect(replyReceipt).toMatchObject({ status: 'applied' });

      // Activity subscription wakes directly on committed inbox.reply / message activity!
      const liveActBatch = await pendingActEvent;
      const liveActEvent = liveActBatch.events.find(e => e.commitSequence >= replyReceipt.commitSequence) ?? liveActBatch.events.at(-1)!;
      expect(liveActEvent.commitSequence).toBeGreaterThanOrEqual(replyReceipt.commitSequence);
      const midActThrough = liveActBatch.through;
      const midActWatermark = liveActEvent.commitSequence;

      // Inbox subscription wakes online with resolved todo while open list empties; system subscription wakes on post-restart edit.
      const inboxLiveUpdate = await pendingInboxLive;
      expect(inboxLiveUpdate.items).toContainEqual(expect.objectContaining({
        itemId: 'ask-pm-1', status: 'resolved', createdAtMs: recordedCreatedAtMs, updatedAtMs: expect.any(Number),
      }));
      expect((await client2.query(req('inbox.list', {}) as Parameters<typeof client2.query>[0]) as InboxSnapshot).items.filter(i => i.status === 'open')).toEqual([]);

      const pmSubject = { kind: 'role' as const, id: pmId };
      const postRestartEdit = await client2.command(req('organization.reviseSettings',
        { subject: pmSubject, settings: { prompt: '恢复正常' } }, world, { expectedVersion: settingsVersion + 1 }) as Parameters<typeof client2.command>[0]) as {
        result: { itemId: string };
      };
      const sysLiveUpdate = await pendingSysLive;
      expect(sysLiveUpdate.messages.some(m => m.itemId === postRestartEdit.result.itemId)).toBe(true);
      expect(sysLiveUpdate.messages.some(m => m.itemId === noticeItemId)).toBe(false);

      // Verify disconnected catch-up from saved before-restart watermarks for inbox & system as well as activity.
      await reconnectedInbox.return?.();
      await reconnectedSys.return?.();
      const inboxResumed = client2.subscribe(req('inbox.subscribe', {
        afterSequence: beforeRestartInboxWatermark,
      }) as Parameters<typeof client2.subscribe>[0])[Symbol.asyncIterator]();
      const sysResumed = client2.subscribe(req('system.subscribe', {
        afterSequence: beforeRestartSysWatermark,
      }) as Parameters<typeof client2.subscribe>[0])[Symbol.asyncIterator]();
      try {
        const inboxCatchUp = await nextWithin(inboxResumed as AsyncIterator<InboxUpdate>, 'resumed inbox.subscribe catch-up');
        expect(inboxCatchUp.items).toContainEqual(expect.objectContaining({ itemId: 'ask-pm-1', status: 'resolved' }));
        const sysCatchUp = await nextWithin(sysResumed as AsyncIterator<SystemMessageUpdate>, 'resumed system.subscribe catch-up');
        expect(sysCatchUp.messages.some(m => m.itemId === postRestartEdit.result.itemId)).toBe(true);
        expect(sysCatchUp.messages.some(m => m.itemId === noticeItemId || m.body.includes('Skill实验室'))).toBe(false);
      } finally {
        await inboxResumed.return?.();
        await sysResumed.return?.();
      }

      // Disconnect activity.subscribe, post a group message mentioning PM, then reconnect from midActWatermark to catch up!
      await actSub.return?.();
      const post2 = await client2.command(req('conversation.send', {
        conversationId: 'team-sync', kind: 'post', mentions: [pmRole],
        messageId: 'group-2', body: '重启后追平消息',
      }) as Parameters<typeof client2.command>[0]) as { commitSequence: number };

      const actResumed = client2.subscribe(req('activity.subscribe', {
        roleId: pmId, after: midActThrough,
      }) as Parameters<typeof client2.subscribe>[0])[Symbol.asyncIterator]();
      try {
        const caught: ActivityEvent[] = [];
        while (!caught.some(e => e.commitSequence === post2.commitSequence)) {
          const batch = await nextWithin(actResumed as AsyncIterator<ActivityUpdate>, 'resumed activity.subscribe catch-up');
          caught.push(...batch.events);
        }
        expect(caught.every(e => e.commitSequence > midActWatermark)).toBe(true);
        expect(caught.some(e => e.commitSequence === post2.commitSequence)).toBe(true);
        expect(caught.some(e => e.eventId === liveActEvent.eventId)).toBe(false);
      } finally { await actResumed.return?.(); }
    } finally {
      await actSub.return?.();
      await reconnectedInbox.return?.();
      await reconnectedSys.return?.();
    }
  } finally {
    await firstEngine?.stop();
    await secondEngine?.stop();
    rmSync(socketDirectory(endpoint), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
