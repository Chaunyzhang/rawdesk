import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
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
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import { mailHandlers } from '../../src/runtime/mail-routes.js';
import { engineOperationGroups } from '../../src/runtime/operation-groups.js';
import { controls, maxControlIdBytes } from '../../src/runtime/owner-control.js';
import { cliMethods, cliWire, worldReaders } from '../../src/runtime/readers.js';
import { privateWriterGroup } from '../../src/runtime/writer-config.js';
import { startEngine } from '../../src/server.js';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAF0lEQVR4nGP4w8BAEiJN9aiGUQ1DSgMA9a78AVcOhtgAAAAASUVORK5CYII=';
const engineEntry = new URL('../../target/src/main.js', import.meta.url);

async function nextEvent<T>(iter: AsyncIterator<T>, label: string, failed?: Promise<never>): Promise<T> {
  const result = await (failed
    ? Promise.race([iter.next(), failed.catch(err => {
        throw Error(`${label}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      })])
    : iter.next());
  if (result.done) throw Error(label + ' ended unexpectedly');
  return result.value;
}

function seedViewWorld(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const instance = { deviceId: 'local', instanceId: basename(root) };
  const endpoint: LocalEndpoint = { instanceRoot: root, instanceId: instance.instanceId };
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

  const seeded = openWorldDatabase({ world, path: dbPath, testSkipFullfsync: true });
  let pmSecret = '';
  try {
    const writer = worldTransactions(seeded, world, checkSessionWrite);
    const mail = mailHandlers(world, dirname(dbPath));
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

  mkdirSync(socketDirectory(endpoint), { recursive: true });
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
  const req = <M extends string>(method: M, params: Record<string, unknown>, target: Record<string, unknown> = world, extra: Record<string, unknown> = {}) =>
    ({ protocolMajor: 1 as const, commandId: randomUUID(), method, target, params, ...extra });

  return { root, instance, endpoint, world, ids, pmId, workerId, pmRole, pmSecret, req };
}

async function bootEngineProcess(
  root: string,
  instance: { deviceId: string; instanceId: string },
  endpoint: LocalEndpoint,
  launch: string,
  previous: { world: WorldAddress; build: { buildId: string; artifactDigest: string }; engineLaunchId: string; writerEpoch: number }[] = [],
) {
  const child: ChildProcess = fork(engineEntry, ['--instance=' + instance.instanceId],
    { cwd: root, execArgv: [], env: testEnvironment({ RAWDESK_EXECUTION_LINK: '3f08-link' }), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  let stopping = false;
  const exited: Promise<never> = closed.then(([code, sig]) => {
    if (!stopping) throw Error(`Engine exited unexpectedly (code=${code ?? 'null'}, signal=${sig ?? 'null'}): ${stderr}`);
    return new Promise<never>(() => {});
  });
  void exited.catch(() => {});
  const started = once(child, 'message');
  child.send({
    instance, endpoint, launch, buildId: basename(root), previous,
    build: { buildId: '3f08', artifactDigest: '1'.repeat(64) },
  });
  await Promise.race([started, closed.then(() => { throw Error(stderr || 'Engine exited before registration'); })]);
  return {
    client: engineAt(endpoint, launch),
    exited,
    async stop() {
      stopping = true;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    },
  };
}

type EngineClient = Awaited<ReturnType<typeof engineAt>>;

async function withInProcessEngine(
  prefix: string,
  run: (ctx: ReturnType<typeof seedViewWorld> & { client: EngineClient }) => Promise<void>,
) {
  const ctx = seedViewWorld(prefix);
  const enrollment = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + maxControlIdBytes + 65);
  const options = {
    instance: ctx.instance,
    endpoint: ctx.endpoint,
    launch: '3f08-' + randomUUID().slice(0, 8),
    buildId: basename(ctx.root),
    build: { buildId: '3f08', artifactDigest: '1'.repeat(64) },
    previous: [],
  };
  const control = controls(options, enrollment);
  control.load();
  const finalReaders = createFinalReaders(engineEntry);
  let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
  try {
    engine = await startEngine(options, {
      baseGroup: false,
      writerEntry: engineEntry,
      writerData: { options, enrollment },
      groups: engineOperationGroups(privateWriterGroup, { operations: cliMethods, validate: cliWire }),
      worldReader: id => finalReaders.worldReader(options, id),
      readers: worldReaders(options, control, finalReaders),
    });
    await run({ ...ctx, client: engineAt(ctx.endpoint, options.launch) });
  } finally {
    await engine?.close();
    await finalReaders.closeFinalReaders();
    rmSync(socketDirectory(ctx.endpoint), { recursive: true, force: true });
    rmSync(ctx.root, { recursive: true, force: true });
  }
}

it('preserves notifications, avatar, open inbox items, group members, and catch-up subscriptions across an engine restart', async () => {
  const { root, instance, endpoint, world, pmId, workerId, pmRole, pmSecret, req } = seedViewWorld('rd-3f08-restart-');
  const ownerAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
  const rawAuthor = { ...world, kind: 'role', subjectId: BUILTIN_RAW_ROLE_ID };
  const pmAuthor = { ...world, kind: 'role', subjectId: pmId };
  const workerAuthor = { ...world, kind: 'role', subjectId: workerId };

  let firstEngine: Awaited<ReturnType<typeof bootEngineProcess>> | undefined;
  let secondEngine: Awaited<ReturnType<typeof bootEngineProcess>> | undefined;
  try {
    firstEngine = await bootEngineProcess(root, instance, endpoint, 'slice-3f-08-a');
    const client = firstEngine.client;

    const roster = await client.query(req('organization.read', {}, instance) as Parameters<typeof client.query>[0]) as {
      worlds: CreatedOrganization[];
    };
    expect(roster.worlds[0]?.world).toEqual(world);
    expect((await client.query(req('inbox.list', {}) as Parameters<typeof client.query>[0])).items).toEqual([]);

    expect(await client.command(req('notifications.configure', { enabled: true, sound: true }, world, { expectedVersion: 0 }) as Parameters<typeof client.command>[0]))
      .toMatchObject({ status: 'applied', result: { version: 1, settings: { enabled: true, sound: true } } });

    const sysSub = client.subscribe(req('system.subscribe', { afterSequence: 0 }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
    let noticeItemId = '';
    let labItemId = '';
    let settingsVersion = 1;
    let askedVersion = 1;
    let askedItem!: InboxSnapshot['items'][number];
    let avatarRef: RoleAvatarRef | undefined;
    let beforeRestartSysWatermark = 0;
    let beforeRestartInboxWatermark = 0;

    try {
      const initialSysLive = await nextEvent(sysSub as AsyncIterator<SystemMessageUpdate>, 'system.subscribe initial', firstEngine.exited);
      expect(initialSysLive.messages.map(m => m.body)).toEqual([
        '老板创建了世界，包含 0 个节点和 1 个岗位（RAW）。',
        '老板新增了组织「测试组织」。',
      ]);

      const pmSubject = { kind: 'role' as const, id: pmId };
      const pmObj = roster.worlds[0]!.structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === pmId)!;
      await client.command(req('organization.update', {
        subject: pmSubject, changes: { displayName: 'PM-更新' }, avatar: { bytesBase64: png },
      }, world, { expectedVersion: pmObj.version }) as Parameters<typeof client.command>[0]);
      const rosterAfterAvatar = await client.query(req('organization.read', {}, instance) as Parameters<typeof client.query>[0]) as {
        worlds: CreatedOrganization[];
      };
      const pmAfterAvatar = rosterAfterAvatar.worlds[0]!.structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === pmId)!;
      avatarRef = pmAfterAvatar.avatar;
      expect(avatarRef?.mediaType).toBe('image/png');

      settingsVersion = pmAfterAvatar.version;
      const reviseReceipt = await client.command(req('organization.reviseSettings',
        { subject: pmSubject, settings: { prompt: '重启前职责' } }, world, { expectedVersion: settingsVersion }) as Parameters<typeof client.command>[0]) as {
        result: { itemId: string };
      };
      noticeItemId = reviseReceipt.result.itemId;

      const labReceipt = await client.command(req('organization.create', {
        kind: 'node', id: 'lab', carriesBudget: true, carriesCredentials: true, displayName: 'Skill实验室',
        executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'lab' },
      }, world, { expectedVersion: 0 }) as Parameters<typeof client.command>[0]);
      expect(labReceipt).toMatchObject({ status: 'applied', result: { kind: 'node', id: 'lab', version: 1 } });

      let sawLabNotice = false;
      while (!sawLabNotice) {
        const update = await nextEvent(sysSub as AsyncIterator<SystemMessageUpdate>, 'system.subscribe pre-restart', firstEngine.exited);
        const labMsg = update.messages.find(m => m.body === '老板新增了节点「Skill实验室」。');
        if (labMsg) {
          labItemId = labMsg.itemId;
          beforeRestartSysWatermark = update.commitSequence;
          sawLabNotice = true;
        }
      }

      const pmAskCmdId = randomUUID();
      const askBeforeMs = Date.now();
      const askReceipt = await client.command({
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
      } as Parameters<typeof client.command>[0]) as { status: string; result?: { createdAtMs?: number } };
      const askAfterMs = Date.now();
      expect(askReceipt).toMatchObject({ status: 'applied' });
      expect(askReceipt.result?.createdAtMs).toBeGreaterThanOrEqual(askBeforeMs);
      expect(askReceipt.result?.createdAtMs).toBeLessThanOrEqual(askAfterMs);

      const inboxPage = await client.query(req('inbox.list', {}) as Parameters<typeof client.query>[0]) as InboxSnapshot;
      expect(inboxPage.items).toHaveLength(1);
      askedItem = inboxPage.items[0]!;
      expect(askedItem.itemId).toBe('ask-pm-1');
      expect(askedItem.status).toBe('open');
      expect(askedItem.createdAtMs).toBe(askReceipt.result!.createdAtMs);
      askedVersion = askedItem.version!;
      beforeRestartInboxWatermark = inboxPage.position.watermark;

      await client.command(req('conversation.open', {
        conversationId: 'team-sync', members: [ownerAuthor, rawAuthor, pmAuthor],
      }) as Parameters<typeof client.command>[0]);
      await client.command(req('conversation.send', {
        conversationId: 'team-sync', kind: 'post', mentions: [pmRole],
        messageId: 'group-1', body: '同步群消息',
      }) as Parameters<typeof client.command>[0]);
    } finally {
      await sysSub.return?.();
    }

    await firstEngine.stop();
    firstEngine = undefined;

    secondEngine = await bootEngineProcess(root, instance, endpoint, 'slice-3f-08-b', [
      { world, build: { buildId: '3f08', artifactDigest: '1'.repeat(64) }, engineLaunchId: 'slice-3f-08-a', writerEpoch: 1 },
    ]);
    const client2 = secondEngine.client;

    const inboxAfterRestart = await client2.query(req('inbox.list', {}) as Parameters<typeof client2.query>[0]) as InboxSnapshot;
    expect(inboxAfterRestart.items).toEqual([askedItem]);
    expect(await client2.query(req('notifications.status', {}) as Parameters<typeof client2.query>[0])).toMatchObject({
      settings: { enabled: true, sound: true }, version: 1,
    });

    const roster2 = await client2.query(req('organization.read', {}, instance) as Parameters<typeof client2.query>[0]) as {
      worlds: CreatedOrganization[];
    };
    const pmAfter = roster2.worlds[0]!.structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === pmId)!;
    expect(pmAfter.values.displayName).toBe('PM-更新');
    expect(pmAfter.avatar).toEqual(avatarRef);
    const avatarImage = await client2.query(req('organization.readAvatar', { ref: pmAfter.avatar! }) as Parameters<typeof client2.query>[0]) as RoleAvatarImage;
    expect(avatarImage).toEqual({ ref: avatarRef, bytesBase64: png });

    expect(await client2.query(req('conversation.members', { conversationId: 'team-sync' }) as Parameters<typeof client2.query>[0])).toEqual({
      conversationId: 'team-sync',
      kind: 'group',
      memberVersion: 1,
      members: [ownerAuthor, rawAuthor, pmAuthor],
    });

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
        const primed = await nextEvent(actSub as AsyncIterator<ActivityUpdate>, 'activity.subscribe primed', secondEngine.exited);
        if (primed.caughtUp) {
          expect(primed.through.commitSequence).toBeGreaterThanOrEqual(actBefore.position.watermark);
          break;
        }
      }
      const primedInbox = await nextEvent(reconnectedInbox as AsyncIterator<InboxUpdate>, 'restarted inbox.subscribe primed', secondEngine.exited);
      expect(primedInbox.items.map(i => ({ itemId: i.itemId, status: i.status }))).toEqual([{ itemId: 'ask-pm-1', status: 'open' }]);
      const primedSys = await nextEvent(reconnectedSys as AsyncIterator<SystemMessageUpdate>, 'restarted system.subscribe primed', secondEngine.exited);
      expect(primedSys.messages.filter(m => m.kind === 'organization.changed').map(m => ({ itemId: m.itemId, body: m.body }))).toEqual([
        { itemId: labItemId, body: '老板新增了节点「Skill实验室」。' },
      ]);

      const pendingActEvent = nextEvent(actSub as AsyncIterator<ActivityUpdate>, 'live activity.subscribe wakeup', secondEngine.exited);
      const pendingInboxLive = nextEvent(reconnectedInbox as AsyncIterator<InboxUpdate>, 'restarted inbox.subscribe', secondEngine.exited);
      const pendingSysLive = nextEvent(reconnectedSys as AsyncIterator<SystemMessageUpdate>, 'restarted system.subscribe', secondEngine.exited);
      void pendingActEvent.catch(() => {});
      void pendingInboxLive.catch(() => {});
      void pendingSysLive.catch(() => {});

      const replyCmd = req('inbox.reply', {
        kind: 'answer', itemId: 'ask-pm-1', messageId: 'ans-msg-1',
        causeKind: 'message', causeId: 'ask-msg-1', body: '同意执行',
      }, world, { expectedVersion: askedVersion });
      const replyReceipt = await client2.command(replyCmd as Parameters<typeof client2.command>[0]) as { status: string; commitSequence: number };
      expect(replyReceipt.status).toBe('applied');

      const liveActBatch = await pendingActEvent;
      const liveActEvent = liveActBatch.events.find(e => e.commitSequence === replyReceipt.commitSequence)!;
      expect(liveActEvent.commandId).toBe(replyCmd.commandId);
      const midActThrough = liveActBatch.through;
      const midActWatermark = liveActEvent.commitSequence;

      const inboxLiveUpdate = await pendingInboxLive;
      expect(inboxLiveUpdate.items).toEqual([expect.objectContaining({
        itemId: 'ask-pm-1', status: 'resolved', createdAtMs: askedItem.createdAtMs, updatedAtMs: expect.any(Number),
      })]);
      expect((await client2.query(req('inbox.list', {}) as Parameters<typeof client2.query>[0]) as InboxSnapshot).items.filter(i => i.status === 'open')).toEqual([]);

      const pmSubject = { kind: 'role' as const, id: pmId };
      const postRestartEdit = await client2.command(req('organization.reviseSettings',
        { subject: pmSubject, settings: { prompt: '恢复正常' } }, world, { expectedVersion: settingsVersion + 1 }) as Parameters<typeof client2.command>[0]) as {
        result: { itemId: string };
      };
      const sysLiveUpdate = await pendingSysLive;
      expect(sysLiveUpdate.messages.map(m => ({ itemId: m.itemId, body: m.body }))).toEqual([
        { itemId: postRestartEdit.result.itemId, body: '老板更新了岗位「PM-更新」的提示词。' },
      ]);

      await reconnectedInbox.return?.();
      await reconnectedSys.return?.();
      const inboxResumed = client2.subscribe(req('inbox.subscribe', {
        afterSequence: beforeRestartInboxWatermark,
      }) as Parameters<typeof client2.subscribe>[0])[Symbol.asyncIterator]();
      const sysResumed = client2.subscribe(req('system.subscribe', {
        afterSequence: beforeRestartSysWatermark,
      }) as Parameters<typeof client2.subscribe>[0])[Symbol.asyncIterator]();
      try {
        const inboxCatchUp = await nextEvent(inboxResumed as AsyncIterator<InboxUpdate>, 'resumed inbox.subscribe catch-up', secondEngine.exited);
        expect(inboxCatchUp.items.map(i => ({ itemId: i.itemId, status: i.status }))).toEqual([{ itemId: 'ask-pm-1', status: 'resolved' }]);
        const sysCatchUp = await nextEvent(sysResumed as AsyncIterator<SystemMessageUpdate>, 'resumed system.subscribe catch-up', secondEngine.exited);
        expect(sysCatchUp.messages.filter(m => m.kind === 'organization.changed').map(m => ({ itemId: m.itemId, body: m.body }))).toEqual([
          { itemId: postRestartEdit.result.itemId, body: '老板更新了岗位「PM-更新」的提示词。' },
        ]);
      } finally {
        await inboxResumed.return?.();
        await sysResumed.return?.();
      }

      await actSub.return?.();
      const send2Cmd = req('conversation.send', {
        conversationId: 'team-sync', kind: 'post', mentions: [pmRole],
        messageId: 'group-2', body: '重启后追平消息',
      });
      const post2 = await client2.command(send2Cmd as Parameters<typeof client2.command>[0]) as { commitSequence: number };

      // Check post-reply member additions also survive as exact ordered updates before reconnect catch-up.
      expect(await client2.command(req('conversation.setMembers', {
        conversationId: 'team-sync', members: [ownerAuthor, rawAuthor, pmAuthor, workerAuthor],
      }, world, { expectedVersion: 1 }) as Parameters<typeof client2.command>[0])).toMatchObject({ status: 'applied', result: { memberVersion: 2 } });

      const actResumed = client2.subscribe(req('activity.subscribe', {
        roleId: pmId, after: midActThrough,
      }) as Parameters<typeof client2.subscribe>[0])[Symbol.asyncIterator]();
      try {
        const caught: ActivityEvent[] = [];
        for (;;) {
          const batch = await nextEvent(actResumed as AsyncIterator<ActivityUpdate>, 'resumed activity.subscribe catch-up', secondEngine.exited);
          caught.push(...batch.events);
          if (batch.caughtUp) break;
        }
        expect(caught.every(e => e.commitSequence > midActWatermark)).toBe(true);
        expect(caught.filter(e => e.eventId === liveActEvent.eventId)).toEqual([]);
        expect(caught.filter(e => e.commandId === send2Cmd.commandId).map(e => e.commitSequence)).toEqual([post2.commitSequence, post2.commitSequence]);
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
}, 25_000);

it('rejects stale notification versions and applies configuration updates at the current version', async () => {
  await withInProcessEngine('rd-3f08-notif-', async ({ world, req, client }) => {
    const initial = await client.query(req('notifications.status', {}) as Parameters<typeof client.query>[0]);
    // A world that never set notifications has them on for what the owner must act on and what went wrong.
    expect(initial).toMatchObject({ version: 0, settings: { enabled: true, sound: false,
      events: { ownerAction: true, done: false, problems: true, system: false }, mutedRoles: [] },
      kinds: { ownerAction: expect.arrayContaining(['approval', 'question']), system: ['execution.accountSwitched', 'runtime.failed', 'runtime.buildFailed'] } });

    await expect(client.command(req('notifications.configure', { enabled: true, sound: true }, world, { expectedVersion: 9 }) as Parameters<typeof client.command>[0]))
      .rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });

    expect(await client.command(req('notifications.configure', { enabled: true, sound: true }, world, { expectedVersion: 0 }) as Parameters<typeof client.command>[0]))
      .toMatchObject({ status: 'applied', result: { version: 1, settings: { enabled: true, sound: true } } });

    expect(await client.query(req('notifications.status', {}) as Parameters<typeof client.query>[0]))
      .toMatchObject({ settings: { enabled: true, sound: true }, version: 1 });
  });
});

it('persists role avatars on organization.update and reads exact image bytes via organization.readAvatar', async () => {
  await withInProcessEngine('rd-3f08-avatar-', async ({ instance, world, pmId, req, client }) => {
    const roster = await client.query(req('organization.read', {}, instance) as Parameters<typeof client.query>[0]) as {
      worlds: CreatedOrganization[];
    };
    const pmObj = roster.worlds[0]!.structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === pmId)!;
    const pmSubject = { kind: 'role' as const, id: pmId };

    const updateReceipt = await client.command(req('organization.update', {
      subject: pmSubject, changes: { displayName: 'PM-更新' }, avatar: { bytesBase64: png },
    }, world, { expectedVersion: pmObj.version }) as Parameters<typeof client.command>[0]) as {
      status: string; result: { version: number };
    };
    expect(updateReceipt.status).toBe('applied');
    expect(updateReceipt.result.version).toBe(pmObj.version + 1);

    const updatedRoster = await client.query(req('organization.read', {}, instance) as Parameters<typeof client.query>[0]) as {
      worlds: CreatedOrganization[];
    };
    const pmUpdated = updatedRoster.worlds[0]!.structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === pmId)!;
    expect(pmUpdated.avatar?.mediaType).toBe('image/png');

    const avatarImage = await client.query(req('organization.readAvatar', { ref: pmUpdated.avatar! }) as Parameters<typeof client.query>[0]) as RoleAvatarImage;
    expect(avatarImage).toEqual({ ref: pmUpdated.avatar, bytesBase64: png });
  });
});

it('emits concise system notices with revisions for large prompts and new nodes while returning full settings in revisions.read', async () => {
  await withInProcessEngine('rd-3f08-sys-', async ({ instance, world, pmId, req, client }) => {
    const initialSys = await client.query(req('system.messages', {}) as Parameters<typeof client.query>[0]) as SystemMessagePage;
    expect(initialSys.messages.map(m => ({ kind: m.kind, body: m.body }))).toEqual([
      { kind: 'organization.changed', body: '老板创建了世界，包含 0 个节点和 1 个岗位（RAW）。' },
      { kind: 'organization.changed', body: '老板新增了组织「测试组织」。' },
    ]);
    expect(initialSys.messages[0]!.details.revisions).toEqual([
      expect.objectContaining({ subject: { kind: 'world', id: world.worldId }, version: 1 }),
      expect.objectContaining({ subject: { kind: 'role', id: BUILTIN_RAW_ROLE_ID }, version: 1 }),
    ]);

    const sysSub = client.subscribe(req('system.subscribe', { afterSequence: 0 }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
    try {
      const initialLive = await nextEvent(sysSub as AsyncIterator<SystemMessageUpdate>, 'system.subscribe initial');
      expect(initialLive.messages.map(m => m.body)).toEqual([
        '老板创建了世界，包含 0 个节点和 1 个岗位（RAW）。',
        '老板新增了组织「测试组织」。',
      ]);

      const roster = await client.query(req('organization.read', {}, instance) as Parameters<typeof client.query>[0]) as {
        worlds: CreatedOrganization[];
      };
      const pmObj = roster.worlds[0]!.structure!.objects.find(o => o.subject.kind === 'role' && o.subject.id === pmId)!;
      const pmSubject = { kind: 'role' as const, id: pmId };
      const largePrompt = '详尽职责-' + 'p'.repeat(1200);

      const pendingPromptNotice = nextEvent(sysSub as AsyncIterator<SystemMessageUpdate>, 'prompt revise notice');
      void pendingPromptNotice.catch(() => {});
      const reviseReceipt = await client.command(req('organization.reviseSettings',
        { subject: pmSubject, settings: { prompt: largePrompt } }, world, { expectedVersion: pmObj.version }) as Parameters<typeof client.command>[0]) as {
        status: string; result: { version: number; itemId: string };
      };
      expect(reviseReceipt.status).toBe('applied');
      expect(reviseReceipt.result.version).toBe(pmObj.version + 1);

      const promptUpdate = await pendingPromptNotice;
      expect(promptUpdate.messages).toHaveLength(1);
      const promptNotice = promptUpdate.messages[0]!;
      expect(promptNotice.itemId).toBe(reviseReceipt.result.itemId);
      expect(promptNotice.kind).toBe('organization.changed');
      expect(promptNotice.body).toBe('老板更新了岗位「事项协调」的提示词、默认帮手岗位。');
      expect(promptNotice.body.length).toBeLessThan(160);
      expect(promptNotice.body).not.toContain(largePrompt);
      expect(await client.query(req('revisions.read', { subject: pmSubject, version: pmObj.version + 1 }) as Parameters<typeof client.query>[0])).toMatchObject({
        state: { version: pmObj.version + 1, settings: { prompt: largePrompt } },
      });

      const pendingLabNotice = nextEvent(sysSub as AsyncIterator<SystemMessageUpdate>, 'lab node notice');
      void pendingLabNotice.catch(() => {});
      const labReceipt = await client.command(req('organization.create', {
        kind: 'node', id: 'lab', carriesBudget: true, carriesCredentials: true, displayName: 'Skill实验室',
        executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'lab' },
      }, world, { expectedVersion: 0 }) as Parameters<typeof client.command>[0]);
      expect(labReceipt).toMatchObject({ status: 'applied', result: { kind: 'node', id: 'lab', version: 1 } });

      const labUpdate = await pendingLabNotice;
      expect(labUpdate.messages).toHaveLength(1);
      expect(labUpdate.messages[0]).toMatchObject({
        kind: 'organization.changed',
        body: '老板新增了节点「Skill实验室」。',
        details: { revisions: [expect.objectContaining({ subject: { kind: 'node', id: 'lab' }, version: 1 })] },
      });
    } finally {
      await sysSub.return?.();
    }
  });
});

it('ignores owner-authored inbox.ask commands while surfacing role-authored asks via inbox.list and inbox.subscribe', async () => {
  await withInProcessEngine('rd-3f08-inbox-', async ({ world, pmId, pmRole, pmSecret, req, client }) => {
    const ownerAuthor = { ...world, kind: 'owner', subjectId: 'owner' };

    await client.command(req('inbox.ask', {
      itemId: 'owner-echo', conversationId: 'owner/' + pmId, messageId: 'owner-ask-msg',
      body: '老板自己发的提问不进收件箱', recipient: ownerAuthor,
    }, pmRole) as Parameters<typeof client.command>[0]);
    expect((await client.query(req('inbox.list', {}) as Parameters<typeof client.query>[0]) as InboxSnapshot).items).toEqual([]);

    const inboxSub = client.subscribe(req('inbox.subscribe', { afterSequence: 0 }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
    try {
      const pendingAlert = nextEvent(inboxSub as AsyncIterator<InboxUpdate>, 'inbox.subscribe pm ask');
      void pendingAlert.catch(() => {});

      const pmAskCmdId = randomUUID();
      const askBeforeMs = Date.now();
      const askReceipt = await client.command({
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
      } as Parameters<typeof client.command>[0]) as { status: string; result?: { createdAtMs?: number } };
      const askAfterMs = Date.now();
      expect(askReceipt).toMatchObject({ status: 'applied' });
      expect(askReceipt.result?.createdAtMs).toBeGreaterThanOrEqual(askBeforeMs);
      expect(askReceipt.result?.createdAtMs).toBeLessThanOrEqual(askAfterMs);

      const alert = await pendingAlert;
      expect(alert.items).toEqual([expect.objectContaining({
        itemId: 'ask-pm-1', status: 'open', body: '请老板确认方案', createdAtMs: askReceipt.result!.createdAtMs,
      })]);

      const page = await client.query(req('inbox.list', {}) as Parameters<typeof client.query>[0]) as InboxSnapshot;
      expect(page.items).toEqual([expect.objectContaining({ itemId: 'ask-pm-1', status: 'open', body: '请老板确认方案' })]);
      expect(page.items[0]!.createdAtMs).toBe(askReceipt.result!.createdAtMs);
      expect(await client.query(req('conversation.timeline', {}, pmRole) as Parameters<typeof client.query>[0])).toMatchObject({
        entries: [{ kind: 'card', value: { itemId: 'ask-pm-1', questionState: 'pending' } }],
      });
    } finally {
      await inboxSub.return?.();
    }
  });
});

it('manages group conversation members with optimistic version checks and reads posted group mail', async () => {
  await withInProcessEngine('rd-3f08-members-', async ({ world, pmId, workerId, pmRole, req, client }) => {
    const ownerAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
    const rawAuthor = { ...world, kind: 'role', subjectId: BUILTIN_RAW_ROLE_ID };
    const pmAuthor = { ...world, kind: 'role', subjectId: pmId };
    const workerAuthor = { ...world, kind: 'role', subjectId: workerId };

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
    expect(await client.query(req('conversation.timeline', {}, pmRole) as Parameters<typeof client.query>[0])).toMatchObject({
      entries: [{ kind: 'message', value: { messageId: 'group-1', threadId: 'group-1', sender: ownerAuthor } }],
    });
    expect(await client.query(req('conversation.members', { conversationId: 'team-sync' }) as Parameters<typeof client.query>[0])).toEqual({
      conversationId: 'team-sync',
      kind: 'group',
      memberVersion: 1,
      members: [ownerAuthor, rawAuthor, pmAuthor],
    });

    await expect(client.command(req('conversation.setMembers', {
      conversationId: 'team-sync', members: [ownerAuthor, rawAuthor],
    }, world, { expectedVersion: 9 }) as Parameters<typeof client.command>[0])).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });

    expect(await client.command(req('conversation.setMembers', {
      conversationId: 'team-sync', members: [ownerAuthor, rawAuthor],
    }, world, { expectedVersion: 1 }) as Parameters<typeof client.command>[0])).toMatchObject({ status: 'applied', result: { memberVersion: 2 } });

    expect(await client.command(req('conversation.setMembers', {
      conversationId: 'team-sync', members: [ownerAuthor, rawAuthor, pmAuthor, workerAuthor],
    }, world, { expectedVersion: 2 }) as Parameters<typeof client.command>[0])).toMatchObject({ status: 'applied', result: { memberVersion: 3 } });

    expect(await client.query(req('conversation.members', { conversationId: 'team-sync' }) as Parameters<typeof client.query>[0])).toEqual({
      conversationId: 'team-sync',
      kind: 'group',
      memberVersion: 3,
      members: [ownerAuthor, rawAuthor, pmAuthor, workerAuthor],
    });
  });
});
