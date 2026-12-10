import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { issueSessionToken, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { platformLayout, type ActivityEvent, type ConversationUpdate, type TargetAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { snapshotReader, startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { put } from '../../src/execution/wake.js';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import { engineOperationGroups } from '../../src/runtime/operation-groups.js';
import { controls, maxControlIdBytes } from '../../src/runtime/owner-control.js';
import { cliMethods, cliWire, worldReaders } from '../../src/runtime/readers.js';
import { privateWriterGroup } from '../../src/runtime/writer-config.js';
import { startEngine } from '../../src/server.js';

describe('Stage-3G read/write separation end-to-end slice', () => {
  it('preserves firstWrite, permissions, watermarks, worker snapshots, and activity/conversation subscriptions across split modules', async () => {
    const tempBase = mkdtempSync(join(tmpdir(), 'rawdesk-slice-3g01-'));
    const instanceId = 'inst-3g01-slice';
    const root = join(tempBase, instanceId);
    const workspaceRoot = join(tempBase, 'workspace');
    const instance = { deviceId: 'dev-3g01-slice', instanceId };
    const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
    const workspace = { ownerDeviceId: instance.deviceId, rootId: 'studio', relativePath: '.' };

    mkdirSync(root, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });
    const endpoint = { instanceId, instanceRoot: root };
    const sockets = socketDirectory(endpoint);
    mkdirSync(sockets, { recursive: true });
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: 'a'.repeat(64) }));

    const enrollment = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + maxControlIdBytes + 65);
    const createCmd = {
      protocolMajor: 1 as const,
      commandId: 'setup-world',
      method: 'organization.create' as const,
      target: instance,
      params: { workspace },
    };
    const world = worldAddressFor(createCmd, owner);
    const applyRequestId = '3g01-company-like';
    const ids = companyLikeIds(world.worldId, applyRequestId);
    const businessId = ids.nodeId;
    const roleMap: Record<string, string> = {
      [BUILTIN_RAW_ROLE_ID]: BUILTIN_RAW_ROLE_ID,
      leader: ids.leadId,
      pm: ids.coordinatorId,
      worker: ids.executorId,
    };
    const roleIdFor = (key: string) => roleMap[key] ?? key;
    const role = (key: string) => ({ ...world, roleId: roleIdFor(key) });
    const author = (kind: 'owner' | 'role', subjectId: string) => ({
      ...world, kind, subjectId: kind === 'role' ? roleIdFor(subjectId) : subjectId,
    });

    const options = {
      instance,
      endpoint,
      launch: 'launch-3g01-1',
      buildId: 'test',
      build: { buildId: 'test', artifactDigest: '1'.repeat(64) },
      presets: '',
      previous: [],
    };
    const entry = new URL('../../target/src/main.js', import.meta.url);

    let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
    let finalReaders: ReturnType<typeof createFinalReaders> | undefined;
    let worldReader: ReturnType<typeof startWorldReader> | undefined;
    let db: ReturnType<typeof openWorldDatabase> | undefined;
    let actIter: AsyncIterator<unknown> | undefined;
    let convIter: AsyncIterator<unknown> | undefined;

    const releaseFirstWriter = Promise.withResolvers<void>();

    try {
      const requestedFirstWriter = Promise.withResolvers<void>();
      const readsEntered = Promise.withResolvers<void>();
      const seenReads = new Set<string>();
      const gatedMethods = ['conversation.read', 'activity.query', 'conversation.deliveryStatus'] as const;
      let readerStarts = 0;

      const control1 = controls(options, enrollment);
      control1.load();
      finalReaders = createFinalReaders(entry, undefined, () => { readerStarts++; return undefined; });
      const groups1 = engineOperationGroups(privateWriterGroup, { operations: cliMethods, validate: cliWire }).map(group => ({
        operations: group.operations,
        validate(wire: unknown) {
          const method = (wire as WireCommandEnvelope)?.method;
          if ((gatedMethods as readonly string[]).includes(method)) {
            seenReads.add(method);
            if (seenReads.size === gatedMethods.length) readsEntered.resolve();
          }
          return group.validate(wire);
        },
      }));
      engine = await startEngine(options, {
        baseGroup: false,
        writerEntry: entry,
        writerData: { options, enrollment },
        groups: groups1,
        worldReader: id => finalReaders!.worldReader(options, id),
        readers: worldReaders(options, control1, finalReaders),
        firstWorld: {
          prewarm() {},
          async close() {},
          take(binding) {
            const { port1, port2 } = new MessageChannel();
            const worker = new Worker(entry, { workerData: { worldBinding: port2 }, transferList: [port2] });
            void releaseFirstWriter.promise.then(() => {
              port1.postMessage(binding, binding.readerPort ? [binding.readerPort] : []);
              port1.close();
            });
            requestedFirstWriter.resolve();
            return worker;
          },
        },
      });

      const client1 = engineAt(endpoint, options.launch);
      const createPromise = client1.command(createCmd);
      await Promise.race([
        requestedFirstWriter.promise,
        createPromise.then(() => { throw new Error('Create returned before binding first writer'); }),
      ]);

      const readsPromise = Promise.all([
        client1.query({ protocolMajor: 1, commandId: 'first-conv', method: 'conversation.read', target: role('raw'), params: {} }),
        client1.query({ protocolMajor: 1, commandId: 'first-act', method: 'activity.query', target: world, params: {} }),
        client1.query({
          protocolMajor: 1, commandId: 'first-deliv', method: 'conversation.deliveryStatus', target: role('raw'),
          params: { conversationId: 'owner/raw' },
        }),
      ]);
      try {
        await Promise.race([
          readsEntered.promise,
          readsPromise.then(() => { throw new Error('Reads returned before first write'); }),
        ]);
        expect(readerStarts).toBe(0);
      } finally {
        releaseFirstWriter.resolve();
      }

      const createdReceipt = await createPromise;
      const [firstConv, firstAct, firstDeliv] = await readsPromise;
      expect(createdReceipt.status).toBe('applied');
      expect((firstConv as { position: { watermark: number } }).position.watermark).toBeGreaterThanOrEqual(createdReceipt.commitSequence);
      expect((firstAct as { position: { watermark: number } }).position.watermark).toBeGreaterThanOrEqual(createdReceipt.commitSequence);
      expect((firstDeliv as DeliveryStatus).position.watermark).toBeGreaterThanOrEqual(createdReceipt.commitSequence);
      expect(readerStarts).toBe(1);

      const applied = await client1.command({
        protocolMajor: 1,
        commandId: 'apply-company',
        method: 'organization.apply',
        target: world,
        params: { requestId: applyRequestId, steps: companyLikeApplySteps() },
      });
      expect(applied.status).toBe('applied');

      await engine.close();
      await finalReaders.closeFinalReaders();
      engine = undefined;
      finalReaders = undefined;

      const dbPath = platformLayout().worldDatabase(root, world.worldId);
      db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
      const writer = worldTransactions(db, world);
      const tokens: Record<string, { secret: string; digest: string }> = {};
      for (const id of ['raw', 'pm', 'leader', 'worker']) {
        const issued = issueSessionToken({
          role: role(id), execution: instance, scope: 'node', worldId: world.worldId, scopeId: businessId, occupancyGeneration: 1,
          sessionId: 'sess-' + id, tree: { treeId: 'tree-' + id, launchId: 'launch-' + id, treeGeneration: 1 },
        });
        tokens[id] = { secret: issued.secret, digest: sessionDigest(issued.secret) };
        writer.commit({ protocolMajor: 1, commandId: 'tok-' + id, method: 'fixture.token', target: world, params: {} }, owner, tx => {
          tx.apply(assignOccupant(tx, role(id), {
            execution: instance, scope: 'node', worldId: world.worldId, scopeId: businessId, accountRef: 'acc-1', accountConfigVersion: '1',
            accountWindowIds: [], grantVersion: 0, ruleVersion: 0, relationVersion: 1, settingsVersion: '1',
            driverVersion: 'test', model: 'test', sessionId: 'sess-' + id,
          }, 0));
          tx.apply(issued.changes);
          return { status: 'applied', commandId: 'tok-' + id, result: {}, commitSequence: tx.commitSequence };
        });
      }
      db.close();
      db = undefined;

      const options2 = {
        ...options,
        launch: 'launch-3g01-2',
        previous: [{ world, writerEpoch: 1, build: options.build, engineLaunchId: options.launch }],
      };
      const control2 = controls(options2, enrollment);
      control2.load();
      finalReaders = createFinalReaders(entry);
      engine = await startEngine(options2, {
        baseGroup: false,
        writerEntry: entry,
        writerData: { options: options2, enrollment },
        groups: engineOperationGroups(privateWriterGroup, { operations: cliMethods, validate: cliWire }),
        worldReader: id => finalReaders!.worldReader(options2, id),
        readers: worldReaders(options2, control2, finalReaders),
      });

      const client2 = engineAt(endpoint, options2.launch);
      const asRole = (
        r: string,
        method: string,
        target: TargetAddress,
        params: Record<string, unknown>,
        commandId: string,
        query = false,
        expectedVersion?: number,
      ) => {
        const inner = { protocolMajor: 1 as const, commandId, method, target, params, ...(expectedVersion !== undefined && { expectedVersion }) };
        const envelope: WireCommandEnvelope = {
          protocolMajor: 1,
          commandId,
          method: query ? 'session.query' : 'session.command',
          target: method === 'organization.read' ? world : target,
          params: { secret: tokens[r]!.secret, command: inner },
        };
        return query ? client2.query(envelope) : client2.command(envelope);
      };

      await client2.command({
        protocolMajor: 1, commandId: 'open-jury', method: 'conversation.open', target: world,
        params: { conversationId: 'jury', members: ['raw', 'pm', 'leader'].map(s => author('role', s)), collector: author('role', 'pm') },
      });
      await asRole('raw', 'conversation.send', world, { messageId: 'm-plain', recipients: [role('pm')], body: '直聊' }, 'send-plain');
      await asRole('raw', 'conversation.send', world, { kind: 'post', conversationId: 'jury', messageId: 'm-group', mentions: [role('pm')], body: '群讨论' }, 'send-group');
      await asRole('raw', 'assignments.dispatch', role('raw'), {
        workspace, scope: 'node', worldId: world.worldId, scopeId: businessId, conversationId: 'jury', messageId: 'm-disp', offeredTo: role('pm'), body: '派单',
      }, 'disp-1');
      const assignList = await client2.query({ protocolMajor: 1, commandId: 'list-a', method: 'assignments.list', target: role('raw'), params: {} }) as { assignments: { assignmentId: string }[] };
      const assignmentId = assignList.assignments[0]!.assignmentId;
      await asRole('pm', 'assignments.claim', role('pm'), { assignmentId }, 'claim-1', false, 1);
      await asRole('raw', 'conversation.send', world, { kind: 'blindReply', conversationId: 'jury', replyId: 'blind-1', body: '盲评意见' }, 'send-blind');
      await asRole('pm', 'conversation.send', world, {
        kind: 'reveal', conversationId: 'jury', replyId: 'blind-1', memberVersion: 1, messageId: 'm-reveal', recipients: [role('leader')],
      }, 'send-reveal');

      await engine.close();
      await finalReaders.closeFinalReaders();
      engine = undefined;
      finalReaders = undefined;

      db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
      const w2 = worldTransactions(db, world);
      const artRef = { holder: instance, artifactId: 'art-1', version: 1, digest: 'a'.repeat(64) };
      w2.commit({ protocolMajor: 1, commandId: 'art-reg', method: 'fixture.artifact', target: world, params: {} }, owner, tx => {
        put(tx, { domain: 'artifacts.version', id: JSON.stringify([instance.deviceId, instance.instanceId, 'art-1', 1]) }, {
          ref: artRef, assignmentId, worktreeId: 'wt-1', byteLength: 12, commit: 'a'.repeat(64), workspace, createdAtMs: 1000,
        });
        put(tx, { domain: 'assignments.delivery', id: 'deliv-1' }, {
          assignmentId, deliveryId: 'deliv-1', commandId: 'deliv-cmd',
          sender: { role: role('pm'), sessionId: 'sess-pm', occupancyGeneration: 1 },
          mail: { role: role('raw'), conversationId: `direct/${JSON.stringify([roleIdFor('raw'), roleIdFor('pm')].sort())}`, messageId: 'm-disp' },
          artifacts: [artRef],
        });
        put(tx, { domain: 'conversations.correction', id: 'm-group' }, {
          commandId: 'send-group',
          message: { role: role('pm'), conversationId: 'jury', messageId: 'm-group' },
          originalAction: { holder: instance, sourceId: 'm-disp', round: { role: role('pm'), sessionId: 'sess-pm', occupancyGeneration: 1, roundId: 'r-1', attemptId: 'a-1' } },
          body: '更正说明',
        });
        put(tx, { domain: 'conversations.blindReply', id: 'blind-2-ref' }, {
          conversationId: 'jury', replyId: 'blind-2', memberVersion: 1,
          author: author('role', 'raw'), collector: author('role', 'pm'),
          body: '关联派单盲评', sourceRefs: [{ holder: instance, sourceId: 'm-disp' }],
          receipt: { commandId: 'blind-2-cmd', commitSequence: tx.commitSequence },
        });
        return { status: 'applied', commandId: 'art-reg', result: {}, commitSequence: tx.commitSequence };
      });

      const snap = snapshotReader(db);
      const snapMailbox = snap({ mailbox: { roleId: roleIdFor('pm'), conversationId: 'jury' } });
      const snapArtPm = snap({
        artifact: { world, ref: artRef, viewer: { author: author('role', 'pm'), trustedOwner: false }, tokenDigest: tokens.pm!.digest },
      });
      const snapArtLeader = snap({
        artifact: { world, ref: artRef, viewer: { author: author('role', 'leader'), trustedOwner: false }, tokenDigest: tokens.leader!.digest },
      });
      db.close();
      db = undefined;

      worldReader = startWorldReader({ path: dbPath, world });
      const workerMailbox = await worldReader.request({ mailbox: { roleId: roleIdFor('pm'), conversationId: 'jury' } });
      const workerArtPm = await worldReader.request({
        artifact: { world, ref: artRef, viewer: { author: author('role', 'pm'), trustedOwner: false }, tokenDigest: tokens.pm!.digest },
      });
      const workerArtLeader = await worldReader.request({
        artifact: { world, ref: artRef, viewer: { author: author('role', 'leader'), trustedOwner: false }, tokenDigest: tokens.leader!.digest },
      });
      await worldReader.close();
      worldReader = undefined;

      expect(workerMailbox.conversationSnapshot?.entries).toEqual(snapMailbox.conversationSnapshot?.entries);
      expect(workerMailbox.conversationSnapshot?.position.watermark).toBe(snapMailbox.conversationSnapshot?.position.watermark);
      expect(workerArtPm.rows.map(r => r.ref.domain)).toEqual(['artifacts.version', 'assignments.assignment', 'session.token']);
      expect(workerArtLeader.rows.map(r => r.ref.domain)).toEqual(['artifacts.version', 'assignments.assignment']);
      expect(workerArtPm).toEqual(snapArtPm);
      expect(workerArtLeader).toEqual(snapArtLeader);

      const options3 = {
        ...options,
        launch: 'launch-3g01-3',
        previous: [{ world, writerEpoch: 1, build: options.build, engineLaunchId: options2.launch }],
      };
      const control3 = controls(options3, enrollment);
      control3.load();
      finalReaders = createFinalReaders(entry);
      engine = await startEngine(options3, {
        baseGroup: false,
        writerEntry: entry,
        writerData: { options: options3, enrollment },
        groups: engineOperationGroups(privateWriterGroup, { operations: cliMethods, validate: cliWire }),
        worldReader: id => finalReaders!.worldReader(options3, id),
        readers: worldReaders(options3, control3, finalReaders),
      });
      const client3 = engineAt(endpoint, options3.launch);
      const qRole = (r: string, method: string, target: TargetAddress, params: Record<string, unknown>, commandId: string) =>
        client3.query({
          protocolMajor: 1, commandId, method: 'session.query',
          target: method === 'organization.read' ? world : target,
          params: { secret: tokens[r]!.secret, command: { protocolMajor: 1, commandId, method, target, params } },
        });
      const cmdRole = (r: string, method: string, target: TargetAddress, params: Record<string, unknown>, commandId: string) =>
        client3.command({
          protocolMajor: 1, commandId, method: 'session.command', target,
          params: { secret: tokens[r]!.secret, command: { protocolMajor: 1, commandId, method, target, params } },
        });

      type ConvSnapshot = { entries: { kind: string; value: { messageId?: string; commitSequence?: number } }[] };
      const convPm = await qRole('pm', 'conversation.read', role('pm'), { conversationId: 'jury' }, 'q-pm') as ConvSnapshot;
      const convLeader = await qRole('leader', 'conversation.read', role('leader'), { conversationId: 'jury' }, 'q-leader') as ConvSnapshot;
      const convOutsider = await qRole('worker', 'conversation.read', role('worker'), { conversationId: 'jury' }, 'q-worker') as ConvSnapshot;
      expect(convPm.entries.filter(e => e.kind === 'blindReply')).toHaveLength(2);
      expect(convLeader.entries.filter(e => e.kind === 'blindReply')).toHaveLength(0);
      const revealMessage = convLeader.entries.find(e => e.kind === 'message' && e.value.messageId === 'm-reveal');
      expect(revealMessage).toBeDefined();
      expect(convOutsider.entries).toEqual([]);

      const delivPm = await qRole('pm', 'conversation.deliveryStatus', role('pm'), { conversationId: 'jury' }, 'q-deliv-pm') as DeliveryStatus;
      const delivPmCmd = await qRole('pm', 'conversation.deliveryStatus', role('pm'), { commandId: 'send-group' }, 'q-deliv-pm-cmd') as DeliveryStatus;
      const delivRaw = await qRole('raw', 'conversation.deliveryStatus', role('raw'), { conversationId: 'jury' }, 'q-deliv-raw') as DeliveryStatus;
      const delivPmDisp = await qRole('pm', 'conversation.deliveryStatus', role('pm'), { commandId: 'disp-1' }, 'q-deliv-disp-pm') as DeliveryStatus;
      const delivLeaderDisp = await qRole('leader', 'conversation.deliveryStatus', role('pm'), { commandId: 'disp-1' }, 'q-deliv-disp-leader') as DeliveryStatus;
      expect(delivPm.messages.map(m => m.message.messageId)).toEqual(['m-group']);
      expect(delivPm.corrections.map(c => c.message.messageId)).toEqual(['m-group']);
      expect(delivPm.position.watermark).toBeGreaterThanOrEqual(snapMailbox.watermark);
      expect(delivPmCmd.messages).toEqual(delivPm.messages);
      expect(delivPmCmd.corrections).toEqual(delivPm.corrections);
      expect(delivRaw.messages).toEqual([]);
      expect(delivRaw.corrections).toEqual([]);
      expect(delivPmDisp.messages.map(m => m.message.messageId)).toEqual(['m-disp']);
      expect(delivLeaderDisp.messages).toEqual([]);

      const assnPm = await qRole('pm', 'assignments.read', world, { assignmentId }, 'q-assn-pm') as AssignmentView;
      const assnLeader = await qRole('leader', 'assignments.read', world, { assignmentId }, 'q-assn-leader') as AssignmentView;
      expect(assnPm.assignment.assignmentId).toBe(assignmentId);
      expect(assnPm.state?.status).toBe('claimed');
      expect(assnPm.deliveries.length).toBe(1);
      expect(assnPm.deliveries[0]!.message?.messageId).toBe('m-disp');
      expect(assnPm.deliveries[0]!.artifacts[0]!.ref.artifactId).toBe('art-1');
      expect(assnLeader.assignment.assignmentId).toBe(assignmentId);
      expect(assnLeader.deliveries.length).toBe(1);
      expect(assnLeader.deliveries[0]!.message).toBeUndefined();

      const actOwner = await client3.query({ protocolMajor: 1, commandId: 'q-act-o', method: 'activity.query', target: world, params: {} }) as {
        position: { watermark: number }; events: ActivityEvent[];
      };
      expect(actOwner.events.length).toBeGreaterThan(0);

      // Start both streams from an earlier sequence and drain their initial batches so both server loops are parked on live wakeups.
      const primeAfter = revealMessage!.value.commitSequence! - 1;
      const actStream = client3.subscribe({
        protocolMajor: 1, commandId: 'sub-act', method: 'activity.subscribe', target: world,
        params: { after: { commitSequence: primeAfter, atCommitEnd: true } },
      });
      actIter = actStream[Symbol.asyncIterator]();

      const convStream = client3.subscribe({
        protocolMajor: 1, commandId: 'sub-conv', method: 'conversation.subscribe', target: role('leader'),
        params: { conversationId: 'jury', after: { commitSequence: primeAfter, atCommitEnd: true } },
      });
      convIter = convStream[Symbol.asyncIterator]();

      const convPrime = await convIter.next();
      expect(convPrime.done).toBe(false);
      // Owner (trustedOwner) sees the consolidated blindReply carrying m-reveal's in-flight delivery instead of a duplicate reveal message.
      expect(convPrime.value).toMatchObject({
        entries: expect.arrayContaining([
          expect.objectContaining({
            kind: 'blindReply',
            mailState: 'inFlight',
            value: expect.objectContaining({ replyId: 'blind-1' }),
            deliveries: expect.arrayContaining([expect.objectContaining({ messageId: 'm-reveal' })]),
          }),
        ]),
      });

      let sawRevealEvent = false;
      let actCaughtUp = false;
      const snapshotRoles = new Set<string>();
      while (!actCaughtUp) {
        const next = await actIter.next();
        expect(next.done).toBe(false);
        const batch = next.value as { events: ActivityEvent[]; caughtUp: boolean };
        actCaughtUp = batch.caughtUp;
        for (const ev of batch.events) {
          if (ev.commandId === 'send-reveal') sawRevealEvent = true;
          if (ev.kind === 'activity.roleSnapshot' && 'roleId' in ev.target) snapshotRoles.add(ev.target.roleId);
        }
      }
      expect(sawRevealEvent).toBe(true);
      expect(snapshotRoles).toContain(roleIdFor('pm'));
      expect(snapshotRoles).toContain(roleIdFor('raw'));

      const pendingAct = (async () => {
        const liveEvents: ActivityEvent[] = [];
        while (!liveEvents.some(e => e.commandId === 'send-follow')) {
          const next = await actIter!.next();
          if (next.done) break;
          const batch = next.value as { events: ActivityEvent[] };
          liveEvents.push(...batch.events);
        }
        return liveEvents;
      })();
      const pendingConv = convIter.next();
      void pendingAct.catch(() => {});
      void pendingConv.catch(() => {});

      await cmdRole('raw', 'conversation.send', world, { kind: 'post', conversationId: 'jury', messageId: 'm-follow', body: '实时订阅验证' }, 'send-follow');

      const liveActivity = await pendingAct;
      expect(liveActivity.some(e => e.commandId === 'send-follow' && e.commitSequence > actOwner.position.watermark)).toBe(true);

      const convNext = await pendingConv;
      expect(convNext.done).toBe(false);
      const convUpdate = convNext.value as ConversationUpdate;
      expect(convUpdate.entries.some(e => e.kind === 'message' && e.value.messageId === 'm-follow')).toBe(true);
      expect(convUpdate.through.commitSequence).toBeGreaterThan(actOwner.position.watermark);

      // Verify activity.query homepage resumeAfter anchors an immediately caught-up activity.subscribe confirmation.
      const actHome = await client3.query({ protocolMajor: 1, commandId: 'q-act-home', method: 'activity.query', target: world, params: {} }) as {
        resumeAfter?: { commitSequence: number; atCommitEnd?: boolean }; committedThrough?: number; originalsThrough?: number;
      };
      expect(actHome.resumeAfter).toEqual({ commitSequence: actHome.committedThrough, atCommitEnd: true });
      const confirmIter = client3.subscribe({
        protocolMajor: 1, commandId: 'sub-confirm', method: 'activity.subscribe', target: world,
        params: { after: actHome.resumeAfter! },
      })[Symbol.asyncIterator]();
      try {
        const confirm = await confirmIter.next();
        expect(confirm.done).toBe(false);
        expect(confirm.value).toEqual({ events: [], from: actHome.resumeAfter, through: actHome.resumeAfter, caughtUp: true });
      } finally {
        await confirmIter.return?.();
      }
    } finally {
      releaseFirstWriter.resolve();
      try { await actIter?.return?.(); } catch {}
      try { await convIter?.return?.(); } catch {}
      try { await engine?.close(); } catch {}
      try { await finalReaders?.closeFinalReaders(); } catch {}
      try { await worldReader?.close(); } catch {}
      try { db?.close(); } catch {}
      rmSync(sockets, { recursive: true, force: true });
      rmSync(tempBase, { recursive: true, force: true });
    }
  }, 25000);
});
