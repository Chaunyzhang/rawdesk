import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BroadcastChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { issueSessionToken, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { platformLayout, type ActivityEvent, type ConversationUpdate, type TargetAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { worldAddressFor } from '@rawdesk/organization/preset';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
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
    const sockParent = mkdtempSync('/tmp/rd3g-');
    const instanceId = 'inst-3g01-slice';
    const root = join(tempBase, instanceId);
    const workspaceRoot = join(tempBase, 'workspace');
    const instance = { deviceId: 'dev-3g01-slice', instanceId };
    const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
    const workspace = { ownerDeviceId: instance.deviceId, rootId: 'studio', relativePath: '.' };

    mkdirSync(root, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });
    const endpoint = { instanceId, instanceRoot: root, serviceRoot: sockParent };
    mkdirSync(socketDirectory(endpoint), { recursive: true });
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: 'a'.repeat(64) }));

    const enrollment = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + maxControlIdBytes + 65);
    const createCmd = {
      protocolMajor: 1 as const,
      commandId: 'setup-world',
      method: 'organization.create' as const,
      target: instance,
      params: { presetId: 'default', workspace },
    };
    const world = worldAddressFor(createCmd, owner);
    const role = (roleId: string) => ({ ...world, roleId });
    const author = (kind: 'owner' | 'role', subjectId: string) => ({ ...world, kind, subjectId });

    const options = {
      instance,
      endpoint,
      launch: 'launch-3g01-1',
      buildId: 'test',
      build: { buildId: 'test', artifactDigest: '1'.repeat(64) },
      presets: join(process.cwd(), 'presets'),
      previous: [],
    };
    const entry = new URL(pathToFileURL(join(process.cwd(), 'apps/engine/target/src/main.js')).href);

    let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
    let finalReaders: ReturnType<typeof createFinalReaders> | undefined;
    let worldReader: ReturnType<typeof startWorldReader> | undefined;
    let db: ReturnType<typeof openWorldDatabase> | undefined;
    let channel: BroadcastChannel | undefined;
    let actIter: AsyncIterator<unknown> | undefined;
    let convIter: AsyncIterator<unknown> | undefined;

    try {
      const control1 = controls(options, enrollment);
      control1.load();
      finalReaders = createFinalReaders(entry);
      engine = await startEngine(options, {
        baseGroup: false,
        writerEntry: entry,
        writerData: { options, enrollment },
        groups: engineOperationGroups(privateWriterGroup, { operations: cliMethods, validate: cliWire }),
        worldReader: id => finalReaders!.worldReader(options, id),
        readers: worldReaders(options, control1, finalReaders),
      });

      const client1 = engineAt(endpoint, options.launch);
      const createPromise = client1.command(createCmd);
      const [createdReceipt, firstConv] = await Promise.all([
        createPromise,
        client1.query({ protocolMajor: 1, commandId: 'first-conv', method: 'conversation.read', target: role('ceo'), params: {} }),
      ]);
      expect(createdReceipt.status).toBe('applied');
      expect((firstConv as { position: { watermark: number } }).position.watermark).toBeGreaterThanOrEqual(createdReceipt.commitSequence);

      await engine.close();
      await finalReaders.closeFinalReaders();
      engine = undefined;
      finalReaders = undefined;

      const dbPath = platformLayout().worldDatabase(root, world.worldId);
      db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
      const writer = worldTransactions(db, world);
      const tokens: Record<string, { secret: string; digest: string }> = {};
      for (const id of ['ceo', 'pm', 'leader', 'worker']) {
        const issued = issueSessionToken({
          role: role(id), execution: instance, businessId: 'business', occupancyGeneration: 1,
          sessionId: 'sess-' + id, tree: { treeId: 'tree-' + id, launchId: 'launch-' + id, treeGeneration: 1 },
        });
        tokens[id] = { secret: issued.secret, digest: sessionDigest(issued.secret) };
        writer.commit({ protocolMajor: 1, commandId: 'tok-' + id, method: 'fixture.token', target: world, params: {} }, owner, tx => {
          tx.apply(assignOccupant(tx, role(id), {
            execution: instance, businessId: 'business', accountRef: 'acc-1', accountConfigVersion: '1',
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
        params: { conversationId: 'jury', members: ['ceo', 'pm', 'leader'].map(s => author('role', s)), collector: author('role', 'pm') },
      });
      await asRole('ceo', 'conversation.send', world, { messageId: 'm-plain', recipients: [role('pm')], body: '直聊' }, 'send-plain');
      await asRole('ceo', 'conversation.send', world, { kind: 'post', conversationId: 'jury', messageId: 'm-group', mentions: [role('pm')], body: '群讨论' }, 'send-group');
      await asRole('ceo', 'assignments.dispatch', role('ceo'), {
        workspace, businessId: 'business', conversationId: 'jury', messageId: 'm-disp', offeredTo: role('pm'), body: '派单',
      }, 'disp-1');
      const assignList = await client2.query({ protocolMajor: 1, commandId: 'list-a', method: 'assignments.list', target: role('ceo'), params: {} }) as { assignments: { assignmentId: string }[] };
      const assignmentId = assignList.assignments[0]!.assignmentId;
      await asRole('pm', 'assignments.claim', role('pm'), { assignmentId }, 'claim-1', false, 1);
      await asRole('ceo', 'conversation.send', world, { kind: 'blindReply', conversationId: 'jury', replyId: 'blind-1', body: '盲评意见' }, 'send-blind');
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
          mail: { role: role('ceo'), conversationId: 'direct/["ceo","pm"]', messageId: 'm-plain' },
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
          author: author('role', 'ceo'), collector: author('role', 'pm'),
          body: '关联派单盲评', sourceRefs: [{ holder: instance, sourceId: 'm-disp' }],
          receipt: { commandId: 'blind-2-cmd', commitSequence: tx.commitSequence },
        });
        return { status: 'applied', commandId: 'art-reg', result: {}, commitSequence: tx.commitSequence };
      });

      const snap = snapshotReader(db);
      const snapMailbox = snap({ mailbox: { roleId: 'pm', conversationId: 'jury', after: 0 } });
      const snapDelivery = snap({ deliveryStatus: { role: role('pm'), lookup: { conversationId: 'jury' } } });
      const snapArtPm = snap({
        artifact: { world, ref: artRef, viewer: { author: author('role', 'pm'), trustedOwner: false }, tokenDigest: tokens.pm!.digest },
      });
      const snapArtLeader = snap({
        artifact: { world, ref: artRef, viewer: { author: author('role', 'leader'), trustedOwner: false }, tokenDigest: tokens.leader!.digest },
      });
      db.close();
      db = undefined;

      worldReader = startWorldReader({ path: dbPath, world });
      const workerMailbox = await worldReader.request({ mailbox: { roleId: 'pm', conversationId: 'jury', after: 0 } });
      const workerDelivery = await worldReader.request({ deliveryStatus: { role: role('pm'), lookup: { conversationId: 'jury' } } });
      const workerArtPm = await worldReader.request({
        artifact: { world, ref: artRef, viewer: { author: author('role', 'pm'), trustedOwner: false }, tokenDigest: tokens.pm!.digest },
      });
      const workerArtLeader = await worldReader.request({
        artifact: { world, ref: artRef, viewer: { author: author('role', 'leader'), trustedOwner: false }, tokenDigest: tokens.leader!.digest },
      });
      await worldReader.close();
      worldReader = undefined;

      expect(workerMailbox).toEqual(snapMailbox);
      expect(workerDelivery).toEqual(snapDelivery);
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

      const convPm = await qRole('pm', 'conversation.read', role('pm'), { conversationId: 'jury' }, 'q-pm') as { blindReplies?: unknown[]; messages: { messageId: string }[] };
      const convLeader = await qRole('leader', 'conversation.read', role('leader'), { conversationId: 'jury' }, 'q-leader') as { blindReplies?: unknown[]; messages: { messageId: string }[] };
      const convOutsider = await qRole('worker', 'conversation.read', role('worker'), { conversationId: 'jury' }, 'q-worker') as { blindReplies?: unknown[]; messages: { messageId: string }[] };
      expect(convPm.blindReplies?.length).toBe(2);
      expect(convLeader.blindReplies).toBeUndefined();
      expect(convLeader.messages.some(m => m.messageId === 'm-reveal')).toBe(true);
      expect(convOutsider.messages).toEqual([]);

      const actOwner = await client3.query({ protocolMajor: 1, commandId: 'q-act-o', method: 'activity.query', target: world, params: {} }) as {
        position: { watermark: number }; events: ActivityEvent[];
      };
      expect(actOwner.events.length).toBeGreaterThan(0);

      const actStream = client3.subscribe({
        protocolMajor: 1, commandId: 'sub-act', method: 'activity.subscribe', target: world, params: { afterSequence: actOwner.position.watermark },
      });
      actIter = actStream[Symbol.asyncIterator]();

      const convStream = client3.subscribe({
        protocolMajor: 1, commandId: 'sub-conv', method: 'conversation.subscribe', target: role('leader'),
        params: { conversationId: 'jury', afterSequence: actOwner.position.watermark },
      });
      convIter = convStream[Symbol.asyncIterator]();

      channel = new BroadcastChannel(options3.launch + '/' + world.worldId);
      channel.postMessage({ kind: 'speechDraft', roleId: 'ceo', conversationId: 'jury' });

      await cmdRole('ceo', 'conversation.send', world, { kind: 'post', conversationId: 'jury', messageId: 'm-follow', body: '实时订阅验证' }, 'send-follow');

      const seenActivity: ActivityEvent[] = [];
      while (!seenActivity.some(e => e.commandId === 'send-follow')) {
        const next = await actIter.next();
        expect(next.done).toBe(false);
        seenActivity.push(next.value as ActivityEvent);
      }
      expect(seenActivity.some(e => e.commandId === 'send-follow' && e.commitSequence > actOwner.position.watermark)).toBe(true);

      const convNext = await convIter.next();
      expect(convNext.done).toBe(false);
      const convUpdate = convNext.value as ConversationUpdate<'wire'>;
      expect(convUpdate.messages.some(m => m.messageId === 'm-follow')).toBe(true);
      expect(convUpdate.commitSequence).toBeGreaterThan(actOwner.position.watermark);
    } finally {
      try { await actIter?.return?.(); } catch {}
      try { await convIter?.return?.(); } catch {}
      try { channel?.close(); } catch {}
      try { await engine?.close(); } catch {}
      try { await finalReaders?.closeFinalReaders(); } catch {}
      try { await worldReader?.close(); } catch {}
      try { db?.close(); } catch {}
      rmSync(sockParent, { recursive: true, force: true });
      rmSync(tempBase, { recursive: true, force: true });
    }
  }, 25000);
});
