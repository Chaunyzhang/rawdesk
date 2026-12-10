import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageChannel, Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkSessionWrite, issueSessionToken, sessionDigest } from '@rawdesk/command-runtime/session-caller';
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
import { mailHandlers } from '../../src/runtime/mail-routes.js';
import { engineOperationGroups } from '../../src/runtime/operation-groups.js';
import { controls, maxControlIdBytes } from '../../src/runtime/owner-control.js';
import { cliMethods, cliWire, worldReaders } from '../../src/runtime/readers.js';
import { privateWriterGroup } from '../../src/runtime/writer-config.js';
import { startEngine } from '../../src/server.js';

const entry = new URL('../../target/src/main.js', import.meta.url);

function createSplitHarness(prefix: string) {
  const tempBase = mkdtempSync(join(tmpdir(), prefix));
  const instanceId = 'inst-' + randomUUID().slice(0, 8);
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
  const baseOptions = {
    instance,
    endpoint,
    buildId: 'test',
    build: { buildId: 'test', artifactDigest: '1'.repeat(64) },
  };

  return {
    tempBase, root, instance, owner, workspace, endpoint, sockets,
    createCmd, world, applyRequestId, businessId, roleIdFor, role, author, baseOptions,
    cleanup() {
      rmSync(sockets, { recursive: true, force: true });
      rmSync(tempBase, { recursive: true, force: true });
    },
  };
}

function seedAppliedWorldWithTokens(h: ReturnType<typeof createSplitHarness>) {
  const dbPath = platformLayout().worldDatabase(h.root, h.world.worldId);
  mkdirSync(join(h.root, 'worlds', 'world-' + h.world.worldId), { recursive: true });
  const db = openWorldDatabase({ path: dbPath, world: h.world, testSkipFullfsync: true });
  const tokens: Record<string, { secret: string; digest: string }> = {};
  try {
    const writer = worldTransactions(db, h.world, checkSessionWrite);
    const mail = mailHandlers(h.world, join(h.root, 'worlds', 'world-' + h.world.worldId));
    expect(execute(writer, h.createCmd, h.owner, mail('organization.create')).status).toBe('applied');
    expect(execute(writer, {
      protocolMajor: 1,
      commandId: 'apply-company',
      method: 'organization.apply',
      target: h.world,
      params: { requestId: h.applyRequestId, steps: companyLikeApplySteps() },
    }, h.owner, mail('organization.apply')).status).toBe('applied');

    for (const id of ['raw', 'pm', 'leader', 'worker']) {
      const issued = issueSessionToken({
        role: h.role(id), execution: h.instance, scope: 'node', worldId: h.world.worldId, scopeId: h.businessId, occupancyGeneration: 1,
        sessionId: 'sess-' + id, tree: { treeId: 'tree-' + id, launchId: 'launch-' + id, treeGeneration: 1 },
      });
      tokens[id] = { secret: issued.secret, digest: sessionDigest(issued.secret) };
      writer.commit({ protocolMajor: 1, commandId: 'tok-' + id, method: 'fixture.token', target: h.world, params: {} }, h.owner, tx => {
        tx.apply(assignOccupant(tx, h.role(id), {
          execution: h.instance, scope: 'node', worldId: h.world.worldId, scopeId: h.businessId, accountRef: 'acc-1', accountConfigVersion: '1',
          accountWindowIds: [], grantVersion: 0, ruleVersion: 0, relationVersion: 1, settingsVersion: '1',
          driverVersion: 'test', model: 'test', sessionId: 'sess-' + id,
        }, 0));
        tx.apply(issued.changes);
        return { status: 'applied', commandId: 'tok-' + id, result: {}, commitSequence: tx.commitSequence };
      });
    }
  } finally {
    db.close();
  }
  return { dbPath, tokens };
}

function asRoleCommand(
  client: ReturnType<typeof engineAt>,
  tokens: Record<string, { secret: string; digest: string }>,
  world: ReturnType<typeof createSplitHarness>['world'],
  r: string,
  method: string,
  target: TargetAddress,
  params: Record<string, unknown>,
  commandId: string,
  expectedVersion?: number,
) {
  return client.command({
    protocolMajor: 1,
    commandId,
    method: 'session.command',
    target,
    params: {
      secret: tokens[r]!.secret,
      command: { protocolMajor: 1 as const, commandId, method, target, params, ...(expectedVersion !== undefined && { expectedVersion }) },
    },
  });
}

function queryAsRole(
  client: ReturnType<typeof engineAt>,
  tokens: Record<string, { secret: string; digest: string }>,
  world: ReturnType<typeof createSplitHarness>['world'],
  r: string,
  method: string,
  target: TargetAddress,
  params: Record<string, unknown>,
  commandId: string,
) {
  return client.query({
    protocolMajor: 1,
    commandId,
    method: 'session.query',
    target: method === 'organization.read' ? world : target,
    params: {
      secret: tokens[r]!.secret,
      command: { protocolMajor: 1 as const, commandId, method, target, params },
    },
  });
}

async function bootEngineInProcess(
  h: ReturnType<typeof createSplitHarness>,
  launch: string,
  previous: { world: ReturnType<typeof createSplitHarness>['world']; writerEpoch: number; build: { buildId: string; artifactDigest: string }; engineLaunchId: string }[] = [],
) {
  const enrollment = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + maxControlIdBytes + 65);
  const options = { ...h.baseOptions, launch, previous };
  const control = controls(options, enrollment);
  control.load();
  const finalReaders = createFinalReaders(entry);
  const engine = await startEngine(options, {
    baseGroup: false,
    writerEntry: entry,
    writerData: { options, enrollment },
    groups: engineOperationGroups(privateWriterGroup, { operations: cliMethods, validate: cliWire }),
    worldReader: id => finalReaders.worldReader(options, id),
    readers: worldReaders(options, control, finalReaders),
  });
  return {
    client: engineAt(h.endpoint, launch),
    async close() {
      await engine.close();
      await finalReaders.closeFinalReaders();
    },
  };
}

describe('Stage-3G read/write separation end-to-end slice', () => {
  it('holds initial default reads until the first world writer binds and starts only one final reader worker', async () => {
    const h = createSplitHarness('rawdesk-slice-3g01-first-');
    const enrollment = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + maxControlIdBytes + 65);
    const options = { ...h.baseOptions, launch: 'launch-3g01-first', previous: [] };
    const releaseFirstWriter = Promise.withResolvers<void>();
    const requestedFirstWriter = Promise.withResolvers<void>();
    const readsEntered = Promise.withResolvers<void>();
    const seenReads = new Set<string>();
    const gatedMethods = ['conversation.read', 'activity.query', 'conversation.deliveryStatus'] as const;
    let readerStarts = 0;

    let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
    let finalReaders: ReturnType<typeof createFinalReaders> | undefined;
    try {
      const control = controls(options, enrollment);
      control.load();
      finalReaders = createFinalReaders(entry, undefined, () => { readerStarts++; return undefined; });
      const groups = engineOperationGroups(privateWriterGroup, { operations: cliMethods, validate: cliWire }).map(group => ({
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
        groups,
        worldReader: id => finalReaders!.worldReader(options, id),
        readers: worldReaders(options, control, finalReaders),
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

      const client = engineAt(h.endpoint, options.launch);
      const createPromise = client.command(h.createCmd);
      await Promise.race([
        requestedFirstWriter.promise,
        createPromise.then(() => { throw new Error('Create returned before binding first writer'); }),
      ]);

      const readsPromise = Promise.all([
        client.query({ protocolMajor: 1, commandId: 'first-conv', method: 'conversation.read', target: h.role('raw'), params: {} }),
        client.query({ protocolMajor: 1, commandId: 'first-act', method: 'activity.query', target: h.world, params: {} }),
        client.query({
          protocolMajor: 1, commandId: 'first-deliv', method: 'conversation.deliveryStatus', target: h.role('raw'),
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
      expect((firstConv as { position: { watermark: number } }).position.watermark).toBe(createdReceipt.commitSequence);
      expect((firstAct as { position: { watermark: number } }).position.watermark).toBe(createdReceipt.commitSequence);
      expect((firstDeliv as DeliveryStatus).position.watermark).toBe(createdReceipt.commitSequence);
      expect(readerStarts).toBe(1);
    } finally {
      releaseFirstWriter.resolve();
      try { await engine?.close(); } catch {}
      try { await finalReaders?.closeFinalReaders(); } catch {}
      h.cleanup();
    }
  });

  it('enforces blind-reply, delivery-status, and assignment read permissions across snapshotReader, worldReader, and IPC', async () => {
    const h = createSplitHarness('rawdesk-slice-3g01-perm-');
    const { dbPath, tokens } = seedAppliedWorldWithTokens(h);
    let running: Awaited<ReturnType<typeof bootEngineInProcess>> | undefined;
    let worldReader: ReturnType<typeof startWorldReader> | undefined;
    let db: ReturnType<typeof openWorldDatabase> | undefined;

    try {
      running = await bootEngineInProcess(h, 'launch-3g01-perm-1');
      await running.client.command({
        protocolMajor: 1, commandId: 'open-jury', method: 'conversation.open', target: h.world,
        params: { conversationId: 'jury', members: ['raw', 'pm', 'leader'].map(s => h.author('role', s)), collector: h.author('role', 'pm') },
      });
      await asRoleCommand(running.client, tokens, h.world, 'raw', 'conversation.send', h.world, { messageId: 'm-plain', recipients: [h.role('pm')], body: '直聊' }, 'send-plain');
      await asRoleCommand(running.client, tokens, h.world, 'raw', 'conversation.send', h.world, { kind: 'post', conversationId: 'jury', messageId: 'm-group', mentions: [h.role('pm')], body: '群讨论' }, 'send-group');
      await asRoleCommand(running.client, tokens, h.world, 'raw', 'assignments.dispatch', h.role('raw'), {
        workspace: h.workspace, scope: 'node', worldId: h.world.worldId, scopeId: h.businessId, conversationId: 'jury', messageId: 'm-disp', offeredTo: h.role('pm'), body: '派单',
      }, 'disp-1');
      const assignList = await running.client.query({ protocolMajor: 1, commandId: 'list-a', method: 'assignments.list', target: h.role('raw'), params: {} }) as { assignments: { assignmentId: string }[] };
      const assignmentId = assignList.assignments[0]!.assignmentId;
      await asRoleCommand(running.client, tokens, h.world, 'pm', 'assignments.claim', h.role('pm'), { assignmentId }, 'claim-1', 1);
      await asRoleCommand(running.client, tokens, h.world, 'raw', 'conversation.send', h.world, { kind: 'blindReply', conversationId: 'jury', replyId: 'blind-1', body: '盲评意见' }, 'send-blind');
      await asRoleCommand(running.client, tokens, h.world, 'pm', 'conversation.send', h.world, {
        kind: 'reveal', conversationId: 'jury', replyId: 'blind-1', memberVersion: 1, messageId: 'm-reveal', recipients: [h.role('leader')],
      }, 'send-reveal');
      await running.close();
      running = undefined;

      db = openWorldDatabase({ path: dbPath, world: h.world, testSkipFullfsync: true });
      const writer = worldTransactions(db, h.world);
      const artRef = { holder: h.instance, artifactId: 'art-1', version: 1, digest: 'a'.repeat(64) };
      writer.commit({ protocolMajor: 1, commandId: 'art-reg', method: 'fixture.artifact', target: h.world, params: {} }, h.owner, tx => {
        put(tx, { domain: 'artifacts.version', id: JSON.stringify([h.instance.deviceId, h.instance.instanceId, 'art-1', 1]) }, {
          ref: artRef, assignmentId, worktreeId: 'wt-1', byteLength: 12, commit: 'a'.repeat(64), workspace: h.workspace, createdAtMs: 1000,
        });
        put(tx, { domain: 'assignments.delivery', id: 'deliv-1' }, {
          assignmentId, deliveryId: 'deliv-1', commandId: 'deliv-cmd',
          sender: { role: h.role('pm'), sessionId: 'sess-pm', occupancyGeneration: 1 },
          mail: { role: h.role('raw'), conversationId: `direct/${JSON.stringify([h.roleIdFor('raw'), h.roleIdFor('pm')].sort())}`, messageId: 'm-disp' },
          artifacts: [artRef],
        });
        put(tx, { domain: 'conversations.correction', id: 'm-group' }, {
          commandId: 'send-group',
          message: { role: h.role('pm'), conversationId: 'jury', messageId: 'm-group' },
          originalAction: { holder: h.instance, sourceId: 'm-disp', round: { role: h.role('pm'), sessionId: 'sess-pm', occupancyGeneration: 1, roundId: 'r-1', attemptId: 'a-1' } },
          body: '更正说明',
        });
        put(tx, { domain: 'conversations.blindReply', id: 'blind-2-ref' }, {
          conversationId: 'jury', replyId: 'blind-2', memberVersion: 1,
          author: h.author('role', 'raw'), collector: h.author('role', 'pm'),
          body: '关联派单盲评', sourceRefs: [{ holder: h.instance, sourceId: 'm-disp' }],
          receipt: { commandId: 'blind-2-cmd', commitSequence: tx.commitSequence },
        });
        return { status: 'applied', commandId: 'art-reg', result: {}, commitSequence: tx.commitSequence };
      });

      const snap = snapshotReader(db);
      const snapMailbox = snap({ mailbox: { roleId: h.roleIdFor('pm'), conversationId: 'jury' } });
      const snapArtPm = snap({
        artifact: { world: h.world, ref: artRef, viewer: { author: h.author('role', 'pm'), trustedOwner: false }, tokenDigest: tokens.pm!.digest },
      });
      const snapArtLeader = snap({
        artifact: { world: h.world, ref: artRef, viewer: { author: h.author('role', 'leader'), trustedOwner: false }, tokenDigest: tokens.leader!.digest },
      });
      db.close();
      db = undefined;

      worldReader = startWorldReader({ path: dbPath, world: h.world });
      const workerMailbox = await worldReader.request({ mailbox: { roleId: h.roleIdFor('pm'), conversationId: 'jury' } });
      const workerArtPm = await worldReader.request({
        artifact: { world: h.world, ref: artRef, viewer: { author: h.author('role', 'pm'), trustedOwner: false }, tokenDigest: tokens.pm!.digest },
      });
      const workerArtLeader = await worldReader.request({
        artifact: { world: h.world, ref: artRef, viewer: { author: h.author('role', 'leader'), trustedOwner: false }, tokenDigest: tokens.leader!.digest },
      });
      await worldReader.close();
      worldReader = undefined;

      expect(workerMailbox.conversationSnapshot?.entries).toEqual(snapMailbox.conversationSnapshot?.entries);
      expect(workerMailbox.conversationSnapshot?.position.watermark).toBe(snapMailbox.conversationSnapshot?.position.watermark);
      expect(workerArtPm.rows.map(r => r.ref.domain)).toEqual(['artifacts.version', 'assignments.assignment', 'session.token']);
      expect(workerArtLeader.rows.map(r => r.ref.domain)).toEqual(['artifacts.version', 'assignments.assignment']);
      expect(workerArtPm).toEqual(snapArtPm);
      expect(workerArtLeader).toEqual(snapArtLeader);

      running = await bootEngineInProcess(h, 'launch-3g01-perm-2', [
        { world: h.world, writerEpoch: 1, build: h.baseOptions.build, engineLaunchId: 'launch-3g01-perm-1' },
      ]);
      type ConvSnapshot = { entries: { kind: string; value: { messageId?: string; replyId?: string } }[] };
      const convPm = await queryAsRole(running.client, tokens, h.world, 'pm', 'conversation.read', h.role('pm'), { conversationId: 'jury' }, 'q-pm') as ConvSnapshot;
      const convLeader = await queryAsRole(running.client, tokens, h.world, 'leader', 'conversation.read', h.role('leader'), { conversationId: 'jury' }, 'q-leader') as ConvSnapshot;
      const convOutsider = await queryAsRole(running.client, tokens, h.world, 'worker', 'conversation.read', h.role('worker'), { conversationId: 'jury' }, 'q-worker') as ConvSnapshot;
      expect(convPm.entries.map(e => ({ kind: e.kind, id: e.kind === 'blindReply' ? e.value.replyId : e.value.messageId }))).toEqual([
        { kind: 'message', id: 'm-group' },
        { kind: 'blindReply', id: 'blind-1' },
        { kind: 'blindReply', id: 'blind-2' },
      ]);
      expect(convLeader.entries.map(e => ({ kind: e.kind, id: e.kind === 'blindReply' ? e.value.replyId : e.value.messageId }))).toEqual([
        { kind: 'message', id: 'm-reveal' },
      ]);
      expect(convOutsider.entries).toEqual([]);

      const delivPm = await queryAsRole(running.client, tokens, h.world, 'pm', 'conversation.deliveryStatus', h.role('pm'), { conversationId: 'jury' }, 'q-deliv-pm') as DeliveryStatus;
      const delivPmCmd = await queryAsRole(running.client, tokens, h.world, 'pm', 'conversation.deliveryStatus', h.role('pm'), { commandId: 'send-group' }, 'q-deliv-pm-cmd') as DeliveryStatus;
      const delivRaw = await queryAsRole(running.client, tokens, h.world, 'raw', 'conversation.deliveryStatus', h.role('raw'), { conversationId: 'jury' }, 'q-deliv-raw') as DeliveryStatus;
      const delivPmDisp = await queryAsRole(running.client, tokens, h.world, 'pm', 'conversation.deliveryStatus', h.role('pm'), { commandId: 'disp-1' }, 'q-deliv-disp-pm') as DeliveryStatus;
      const delivLeaderDisp = await queryAsRole(running.client, tokens, h.world, 'leader', 'conversation.deliveryStatus', h.role('pm'), { commandId: 'disp-1' }, 'q-deliv-disp-leader') as DeliveryStatus;
      expect(delivPm.messages.map(m => m.message.messageId)).toEqual(['m-group']);
      expect(delivPm.corrections.map(c => c.message.messageId)).toEqual(['m-group']);
      expect(delivPm.position.watermark).toBe(snapMailbox.watermark);
      expect(delivPmCmd.messages).toEqual(delivPm.messages);
      expect(delivPmCmd.corrections).toEqual(delivPm.corrections);
      expect(delivRaw.messages).toEqual([]);
      expect(delivRaw.corrections).toEqual([]);
      expect(delivPmDisp.messages.map(m => m.message.messageId)).toEqual(['m-disp']);
      expect(delivLeaderDisp.messages).toEqual([]);

      const assnPm = await queryAsRole(running.client, tokens, h.world, 'pm', 'assignments.read', h.world, { assignmentId }, 'q-assn-pm') as AssignmentView;
      const assnLeader = await queryAsRole(running.client, tokens, h.world, 'leader', 'assignments.read', h.world, { assignmentId }, 'q-assn-leader') as AssignmentView;
      expect(assnPm.assignment.assignmentId).toBe(assignmentId);
      expect(assnPm.state?.status).toBe('claimed');
      expect(assnPm.deliveries.map(d => ({
        messageId: d.message?.messageId,
        artifactIds: d.artifacts.map(a => a.ref.artifactId),
      }))).toEqual([{ messageId: 'm-disp', artifactIds: ['art-1'] }]);
      expect(assnLeader.assignment.assignmentId).toBe(assignmentId);
      expect(assnLeader.deliveries.map(d => ({
        message: d.message,
        artifactIds: d.artifacts.map(a => a.ref.artifactId),
      }))).toEqual([{ message: undefined, artifactIds: ['art-1'] }]);
    } finally {
      try { await running?.close(); } catch {}
      try { await worldReader?.close(); } catch {}
      try { db?.close(); } catch {}
      h.cleanup();
    }
  }, 15000);

  it('delivers consolidated blind replies on catch-up, wakes activity and conversation subscriptions on live commits, and confirms resumeAfter', async () => {
    const h = createSplitHarness('rawdesk-slice-3g01-sub-');
    const { tokens } = seedAppliedWorldWithTokens(h);
    let running: Awaited<ReturnType<typeof bootEngineInProcess>> | undefined;
    let actIter: AsyncIterator<unknown> | undefined;
    let convIter: AsyncIterator<unknown> | undefined;

    try {
      running = await bootEngineInProcess(h, 'launch-3g01-sub-1');
      await running.client.command({
        protocolMajor: 1, commandId: 'open-jury', method: 'conversation.open', target: h.world,
        params: { conversationId: 'jury', members: ['raw', 'pm', 'leader'].map(s => h.author('role', s)), collector: h.author('role', 'pm') },
      });
      await asRoleCommand(running.client, tokens, h.world, 'raw', 'conversation.send', h.world, {
        kind: 'blindReply', conversationId: 'jury', replyId: 'blind-1', body: '盲评意见',
      }, 'send-blind');
      const revealReceipt = await asRoleCommand(running.client, tokens, h.world, 'pm', 'conversation.send', h.world, {
        kind: 'reveal', conversationId: 'jury', replyId: 'blind-1', memberVersion: 1, messageId: 'm-reveal', recipients: [h.role('leader')],
      }, 'send-reveal');

      const actOwner = await running.client.query({ protocolMajor: 1, commandId: 'q-act-o', method: 'activity.query', target: h.world, params: {} }) as {
        position: { watermark: number }; events: ActivityEvent[];
      };
      expect(actOwner.events.map(e => e.commandId)).toContain('send-reveal');

      const primeAfter = revealReceipt.commitSequence - 1;
      actIter = running.client.subscribe({
        protocolMajor: 1, commandId: 'sub-act', method: 'activity.subscribe', target: h.world,
        params: { after: { commitSequence: primeAfter, atCommitEnd: true } },
      })[Symbol.asyncIterator]();
      convIter = running.client.subscribe({
        protocolMajor: 1, commandId: 'sub-conv', method: 'conversation.subscribe', target: h.role('leader'),
        params: { conversationId: 'jury', after: { commitSequence: primeAfter, atCommitEnd: true } },
      })[Symbol.asyncIterator]();

      const convPrime = await convIter.next();
      expect(convPrime.done).toBe(false);
      expect(convPrime.value).toMatchObject({
        entries: [{
          kind: 'blindReply',
          mailState: 'inFlight',
          value: expect.objectContaining({ replyId: 'blind-1', body: '盲评意见' }),
          deliveries: [expect.objectContaining({ messageId: 'm-reveal' })],
        }],
      });

      let sawRevealEvent = false;
      let actCaughtUp = false;
      while (!actCaughtUp) {
        const next = await actIter.next();
        expect(next.done).toBe(false);
        const batch = next.value as { events: ActivityEvent[]; caughtUp: boolean };
        actCaughtUp = batch.caughtUp;
        for (const ev of batch.events) {
          if (ev.commandId === 'send-reveal') sawRevealEvent = true;
        }
      }
      expect(sawRevealEvent).toBe(true);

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

      const followReceipt = await asRoleCommand(running.client, tokens, h.world, 'raw', 'conversation.send', h.world, {
        kind: 'post', conversationId: 'jury', messageId: 'm-follow', body: '实时订阅验证',
      }, 'send-follow');

      const liveActivity = await pendingAct;
      expect(liveActivity.filter(e => e.commandId === 'send-follow').map(e => e.commitSequence)).toContain(followReceipt.commitSequence);

      const convNext = await pendingConv;
      expect(convNext.done).toBe(false);
      const convUpdate = convNext.value as ConversationUpdate;
      expect(convUpdate.entries.map(e => e.kind === 'message' ? e.value.messageId : e.kind)).toEqual(['m-follow']);
      expect(convUpdate.through.commitSequence).toBe(followReceipt.commitSequence);

      const actHome = await running.client.query({ protocolMajor: 1, commandId: 'q-act-home', method: 'activity.query', target: h.world, params: {} }) as {
        resumeAfter?: { commitSequence: number; atCommitEnd?: boolean }; committedThrough?: number;
      };
      expect(actHome.resumeAfter).toEqual({ commitSequence: actHome.committedThrough, atCommitEnd: true });
      const confirmIter = running.client.subscribe({
        protocolMajor: 1, commandId: 'sub-confirm', method: 'activity.subscribe', target: h.world,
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
      try { await actIter?.return?.(); } catch {}
      try { await convIter?.return?.(); } catch {}
      try { await running?.close(); } catch {}
      h.cleanup();
    }
  }, 15000);
});
