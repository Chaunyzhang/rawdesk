import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BroadcastChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { issueSessionToken, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { worldAddressFor } from '@rawdesk/organization/preset';
import { BUILTIN_RAW_ROLE_ID, stablePresetObjectId } from '@rawdesk/organization/world-preset';
import * as groupRead from '@rawdesk/sqlite-store/group-read';
import * as readWorker from '@rawdesk/sqlite-store/read-worker';
import * as sourceVisibility from '@rawdesk/sqlite-store/source-visibility';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { put } from '../../../src/execution/wake.js';
import { worldMutations } from '../../../src/execution/world-commands.js';
import * as activityPage from '../../../src/runtime/activity-page.js';
import { mailHandlers, mailboxReaders } from '../../../src/runtime/mail-routes.js';
import { engineOperationGroups, publicGroups } from '../../../src/runtime/operation-groups.js';
import { worldReaders } from '../../../src/runtime/readers.js';
import * as worldViews from '../../../src/runtime/world-views.js';

const temps: string[] = [];
const dbs: ReturnType<typeof openWorldDatabase>[] = [];

afterEach(() => {
  while (dbs.length) {
    try { dbs.pop()?.close(); } catch {}
  }
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }); } catch {}
  }
});

function seedWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-3g01-'));
  temps.push(dir);
  const instance = { deviceId: 'dev-3g01', instanceId: 'inst-3g01' };
  const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'studio', relativePath: '.' };
  const workspaceRoot = join(dir, 'studio');
  mkdirSync(workspaceRoot, { recursive: true });
  const createCmd: WireCommandEnvelope = {
    protocolMajor: 1,
    commandId: 'setup-org',
    method: 'organization.create',
    target: instance,
    params: { presetId: 'default', workspace },
  };
  const world = worldAddressFor(createCmd as Parameters<typeof worldAddressFor>[0], owner);
  const businessId = stablePresetObjectId(world.worldId, 'default', 'node', 'business');
  const roleIdFor = (key: string) => key === BUILTIN_RAW_ROLE_ID
    ? BUILTIN_RAW_ROLE_ID
    : stablePresetObjectId(world.worldId, 'default', 'role', key);
  const role = (roleId: string) => ({ ...world, roleId: roleIdFor(roleId) });
  const author = (kind: 'owner' | 'role', subjectId: string) => ({
    ...world, kind, subjectId: kind === 'role' ? roleIdFor(subjectId) : subjectId,
  });

  const db = openWorldDatabase({ path: join(dir, 'world.sqlite'), world, testSkipFullfsync: true });
  dbs.push(db);
  const writer = worldTransactions(db, world);
  const presets = fileURLToPath(new URL('../../../../../presets', import.meta.url));
  const mail = mailHandlers(presets, world, workspaceRoot);
  const unused = (): never => { throw new Error('Unexpected assignment service'); };
  const assignments = assignmentHandlers({ settingsFor: unused, artifacts: { registered: unused }, sessions: { revoke: unused } });
  const mutations = worldMutations(db, mail, c => c.principal === 'owner');
  const handlerFor = (method: string): CommandHandler<Record<string, unknown>> =>
    ((mutations as Record<string, CommandHandler<Record<string, unknown>> | undefined>)[method] ??
      (assignments as Record<string, CommandHandler<Record<string, unknown>> | undefined>)[method] ??
      mail(method as Parameters<typeof mail>[0])) as CommandHandler<Record<string, unknown>>;

  const exec = (
    commandId: string,
    method: string,
    target: WireCommandEnvelope['target'],
    params: Record<string, unknown>,
    caller: AuthenticatedCaller = owner,
    extra: Partial<WireCommandEnvelope> = {},
  ) => {
    const wire = { protocolMajor: 1 as const, commandId, method, target, params, ...extra } as WireCommandEnvelope;
    const out = execute(writer, wire, caller, handlerFor(method));
    if (out.status === 'failed') throw new Error(`${commandId}: ${JSON.stringify(out)}`);
    return out;
  };

  exec('setup-org', 'organization.create', instance, { presetId: 'default', workspace }, owner);

  const secrets: Record<string, string> = {};
  const callers: Record<string, AuthenticatedCaller> = {};
  for (const id of ['raw', 'pm', 'leader', 'worker']) {
    const issued = issueSessionToken({
      role: role(id), execution: instance, scope: 'node', worldId: world.worldId, scopeId: businessId, occupancyGeneration: 1,
      sessionId: 'sess-' + id, tree: { treeId: 'tree-' + id, launchId: 'launch-' + id, treeGeneration: 1 },
    });
    secrets[id] = issued.secret;
    const digest = sessionDigest(issued.secret);
    writer.commit({ protocolMajor: 1, commandId: 'tok-' + id, method: 'fixture.token', target: world, params: {} }, owner, tx => {
      tx.apply(assignOccupant(tx, role(id), {
        execution: instance, scope: 'node', worldId: world.worldId, scopeId: businessId, accountRef: 'acc-1', accountConfigVersion: '1',
        accountWindowIds: [], grantVersion: 0, ruleVersion: 0, relationVersion: 1, settingsVersion: '1',
        driverVersion: 'test', model: 'test', sessionId: 'sess-' + id,
      }, 0));
      tx.apply(issued.changes);
      return { status: 'applied', commandId: 'tok-' + id, result: {}, commitSequence: tx.commitSequence };
    });
    const token = JSON.parse(String(db.prepare("SELECT value_json FROM current_rows WHERE domain='session.token' AND id=?").get(digest)!.value_json));
    callers[id] = sessionCaller(token);
  }

  exec('open-jury', 'conversation.open', world, {
    conversationId: 'jury', members: ['raw', 'pm', 'leader'].map(s => author('role', s)), collector: author('role', 'pm'),
  });
  exec('send-plain', 'conversation.send', world, { messageId: 'm-plain', recipients: [role('pm')], body: '直聊消息' }, callers.raw!);
  exec('send-group', 'conversation.send', world, { kind: 'post', conversationId: 'jury', messageId: 'm-group', mentions: [role('pm')], body: '群消息' }, callers.raw!);
  exec('disp-1', 'assignments.dispatch', role('raw'), {
    workspace, scope: 'node', worldId: world.worldId, scopeId: businessId, conversationId: 'jury', messageId: 'm-disp', offeredTo: role('pm'), body: '派单正文',
  }, callers.raw!);

  const assnRow = db.prepare("SELECT id FROM current_rows WHERE domain='assignments.assignment' LIMIT 1").get()!;
  const assignmentId = String(assnRow.id);
  exec('claim-1', 'assignments.claim', role('pm'), { assignmentId }, callers.pm!, { expectedVersion: 1 });
  exec('send-blind', 'conversation.send', world, { kind: 'blindReply', conversationId: 'jury', replyId: 'blind-1', body: '私密打分' }, callers.raw!);
  exec('send-reveal', 'conversation.send', world, {
    kind: 'reveal', conversationId: 'jury', replyId: 'blind-1', memberVersion: 1, messageId: 'm-reveal', recipients: [role('leader')],
  }, callers.pm!);

  const artRef = { holder: instance, artifactId: 'art-1', version: 1, digest: 'a'.repeat(64) };
  writer.commit({ protocolMajor: 1, commandId: 'art-reg', method: 'fixture.artifact', target: world, params: {} }, owner, tx => {
    put(tx, { domain: 'artifacts.version', id: JSON.stringify([instance.deviceId, instance.instanceId, 'art-1', 1]) }, {
      ref: artRef, assignmentId, worktreeId: 'wt-1', byteLength: 12, commit: 'a'.repeat(64), workspace, createdAtMs: 1000,
    });
    put(tx, { domain: 'workspaces.worktree', id: 'wt-1' }, {
      worktreeId: 'wt-1', version: 1, assignmentId, holder: instance, state: 'active',
      repository: { workspace, branch: 'main' }, checkout: { workspace, branch: 'main', volumeId: 'vol-1', fileId: 'file-1' },
    });
    put(tx, { domain: 'assignments.delivery', id: 'deliv-1' }, {
      assignmentId, deliveryId: 'deliv-1', commandId: 'deliv-cmd',
      sender: { role: role('pm'), sessionId: 'sess-pm', occupancyGeneration: 1 },
      mail: { role: role('raw'), conversationId: `direct/${JSON.stringify([roleIdFor('raw'), roleIdFor('pm')].sort())}`, messageId: 'm-plain' },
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
    put(tx, { domain: 'memory.original', id: 'orig-reveal' }, {
      recordId: 'orig-reveal', kind: 'action', role: role('pm'), author: author('role', 'pm'),
      holder: instance, sourceId: 'act-reveal', causeId: 'm-reveal', worldId: world.worldId,
      commandId: 'orig-cmd', body: '揭示引用记录', occurredAtMs: 1234,
    });
    return { status: 'applied', commandId: 'art-reg', result: {}, commitSequence: tx.commitSequence };
  });

  return { db, instance, world, owner, role, author, callers, secrets, artRef };
}

describe('Task-G01 read/write separation unit proofs', () => {
  it('preserves group-read and world-views compatibility re-exports alongside new split modules', () => {
    expect(groupRead.canReadMailSource).toBe(sourceVisibility.canReadMailSource);
    expect(groupRead.readBlindReply).toBe(sourceVisibility.readBlindReply);
    expect(groupRead.readMailOriginal).toBe(sourceVisibility.readMailOriginal);
    expect(groupRead.roleDelivery).toBe(sourceVisibility.roleDelivery);
    expect(readWorker.wakesRole).toBe(groupRead.mailWakesRole);
    expect(worldViews.readWorldActivity).toBe(activityPage.readWorldActivity);
    expect(typeof prepareRound).toBe('function');
    expect(typeof mailHandlers).toBe('function');
    expect(mailboxReaders['conversation.read']).toBeTypeOf('function');
    expect(mailboxReaders['conversation.subscribe']).toBeTypeOf('function');
    expect(typeof engineOperationGroups).toBe('function');
    expect(Array.isArray(publicGroups)).toBe(true);
    expect(publicGroups.length).toBeGreaterThan(0);
    expect(typeof worldReaders).toBe('function');
    expect(typeof activityPage.activityReaders).toBe('function');
  });

  it('enforces blind source visibility and serves split snapshotReader queries consistently', () => {
    const { db, instance, world, owner, role, author, callers, secrets, artRef } = seedWorld();
    const rawViewer = { author: author('role', 'raw'), trustedOwner: false };
    const pmViewer = { author: author('role', 'pm'), trustedOwner: false };
    const leaderViewer = { author: author('role', 'leader'), trustedOwner: false };
    const outsiderViewer = { author: author('role', 'worker'), trustedOwner: false };
    const ownerViewer = { author: author('owner', 'owner'), trustedOwner: true };

    expect(sourceVisibility.readBlindReply(db, rawViewer, 'jury', 'blind-1')?.body).toBe('私密打分');
    expect(sourceVisibility.readBlindReply(db, pmViewer, 'jury', 'blind-1')?.body).toBe('私密打分');
    expect(sourceVisibility.readBlindReply(db, ownerViewer, 'jury', 'blind-1')?.body).toBe('私密打分');
    expect(sourceVisibility.readBlindReply(db, leaderViewer, 'jury', 'blind-1')).toBeUndefined();

    expect(sourceVisibility.canReadMailSource(db, pmViewer, { holder: instance, sourceId: 'm-disp' })).toBe(true);
    expect(sourceVisibility.canReadMailSource(db, leaderViewer, { holder: instance, sourceId: 'm-disp' })).toBe(false);
    expect(sourceVisibility.canReadMailSource(db, leaderViewer, { holder: instance, sourceId: 'm-reveal' })).toBe(true);
    expect(sourceVisibility.canReadMailSource(db, outsiderViewer, { holder: instance, sourceId: 'm-reveal' })).toBe(false);
    expect(sourceVisibility.readMailOriginal(db, leaderViewer, 'orig-reveal')?.body).toBe('揭示引用记录');
    expect(sourceVisibility.readMailOriginal(db, outsiderViewer, 'orig-reveal')).toBeUndefined();

    const snap = readWorker.snapshotReader(db);
    const wholeMailbox = snap({ mailbox: { roleId: role('pm').roleId, after: 0 } });
    const convMailbox = snap({ mailbox: { roleId: role('pm').roleId, conversationId: 'jury', after: 0 } });
    expect(wholeMailbox.rows.length).toBeGreaterThan(convMailbox.rows.length);
    expect(convMailbox.rows.some(r => r.ref.domain === 'conversations.message' && r.ref.id === 'm-group')).toBe(true);

    const incEmpty = snap({ mailbox: { roleId: role('pm').roleId, conversationId: 'jury', after: wholeMailbox.watermark } });
    expect(incEmpty.rows).toEqual([]);

    const delivConv = snap({ deliveryStatus: { role: role('pm'), lookup: { conversationId: 'jury' } } });
    const delivCmd = snap({ deliveryStatus: { role: role('pm'), lookup: { commandId: 'send-group' } } });
    expect(delivConv.rows.map(r => r.ref)).toEqual([
      { domain: 'conversations.roundDelivery', id: JSON.stringify(['m-group', role('pm').roleId]) },
      { domain: 'conversations.correction', id: 'm-group' },
    ]);
    expect(delivCmd.rows).toEqual(delivConv.rows);
    expect(snap({ deliveryStatus: { role: role('raw'), lookup: { conversationId: 'jury' } } }).rows).toEqual([]);

    const artPm = snap({ artifact: { world, ref: artRef, viewer: pmViewer, tokenDigest: sessionDigest(secrets.pm!) } });
    const artLeader = snap({ artifact: { world, ref: artRef, viewer: leaderViewer, tokenDigest: sessionDigest(secrets.leader!) } });
    const artNoToken = snap({ artifact: { world, ref: artRef, viewer: pmViewer, tokenDigest: undefined } });
    expect(artPm.rows.map(r => r.ref.domain)).toEqual(['artifacts.version', 'assignments.assignment', 'session.token']);
    expect(artLeader.rows.map(r => r.ref.domain)).toEqual(['artifacts.version', 'assignments.assignment']);
    expect(artNoToken.rows.map(r => r.ref.domain)).toEqual(['artifacts.version', 'assignments.assignment']);

    const actOwner = activityPage.readWorldActivity(db, world, {
      request: { protocolMajor: 1, commandId: 'act-q', method: 'activity.query', target: world, params: {} },
      caller: owner, trustedOwner: true,
    }, { connectionGeneration: 1 });
    expect('events' in actOwner && actOwner.events.length).toBeGreaterThan(0);

    const actLeaderRaw = worldViews.readWorldActivity(db, world, {
      request: { protocolMajor: 1, commandId: 'act-s', method: 'activity.subscribe', target: world, params: { roleId: role('raw').roleId, afterSequence: 0 } },
      caller: callers.leader!, trustedOwner: false, after: 0,
    }, { connectionGeneration: 1 });
    expect(actLeaderRaw.events.length).toBeGreaterThan(0);

    const tx = {
      world,
      readRow: (ref: { domain: string; id: string }) => {
        const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
        return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
      },
    };
    const juryView = worldViews.readWorldView(db, tx, {
      request: { protocolMajor: 1, commandId: 'wv-jury', method: 'conversation.read', target: role('pm'), params: { conversationId: 'jury' } },
      caller: callers.pm!, trustedOwner: false,
    }) as { messages: unknown[]; blindReplies?: unknown[] };
    const defaultView = worldViews.readWorldView(db, tx, {
      request: { protocolMajor: 1, commandId: 'wv-def', method: 'conversation.read', target: role('pm'), params: {} },
      caller: callers.pm!, trustedOwner: false,
    }) as { messages: unknown[] };
    expect(juryView.messages.length).toBe(1);
    expect(juryView.blindReplies?.length).toBe(2);
    expect(defaultView.messages.length).toBeGreaterThan(juryView.messages.length);

    const delivViewPm = worldViews.readWorldView(db, tx, {
      request: { protocolMajor: 1, commandId: 'wv-deliv-pm', method: 'conversation.deliveryStatus', target: role('pm'), params: { conversationId: 'jury' } },
      caller: callers.pm!, trustedOwner: false,
    }) as ReturnType<typeof groupRead.readGroupDeliveryStatus>;
    const directDelivPm = groupRead.readGroupDeliveryStatus(db, pmViewer, role('pm'), { conversationId: 'jury' });
    expect(delivViewPm.messages.map(m => m.message.messageId)).toEqual(['m-group']);
    expect(delivViewPm.corrections.map(c => c.message.messageId)).toEqual(['m-group']);
    expect({ ...delivViewPm, position: { ...delivViewPm.position, snapshotId: '' } }).toEqual({
      ...directDelivPm,
      position: { ...directDelivPm.position, snapshotId: '' },
    });

    const delivViewRaw = worldViews.readWorldView(db, tx, {
      request: { protocolMajor: 1, commandId: 'wv-deliv-raw', method: 'conversation.deliveryStatus', target: role('raw'), params: { conversationId: 'jury' } },
      caller: callers.raw!, trustedOwner: false,
    }) as ReturnType<typeof groupRead.readGroupDeliveryStatus>;
    expect(delivViewRaw.messages).toEqual([]);
    expect(delivViewRaw.corrections).toEqual([]);

    const delivPmDisp = worldViews.readWorldView(db, tx, {
      request: { protocolMajor: 1, commandId: 'wv-deliv-pm-disp', method: 'conversation.deliveryStatus', target: role('pm'), params: { commandId: 'disp-1' } },
      caller: callers.pm!, trustedOwner: false,
    }) as ReturnType<typeof groupRead.readGroupDeliveryStatus>;
    const delivLeaderDisp = worldViews.readWorldView(db, tx, {
      request: { protocolMajor: 1, commandId: 'wv-deliv-leader-disp', method: 'conversation.deliveryStatus', target: role('pm'), params: { commandId: 'disp-1' } },
      caller: callers.leader!, trustedOwner: false,
    }) as ReturnType<typeof groupRead.readGroupDeliveryStatus>;
    expect(delivPmDisp.messages.map(m => m.message.messageId)).toEqual(['m-disp']);
    expect(delivLeaderDisp.messages).toEqual([]);
  });

  it('wakes activityReaders only on matching roundChanged broadcasts and ignores speechDraft', async () => {
    const instance = { deviceId: 'dev-3g01', instanceId: 'inst-3g01' };
    const world = { ...instance, worldId: 'w-act-' + randomUUID() };
    const raw = { ...world, roleId: BUILTIN_RAW_ROLE_ID };
    const pm = { ...world, roleId: 'pm' };
    const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
    const launch = 'g01-act-' + randomUUID();
    const channel = new BroadcastChannel(launch + '/' + world.worldId);
    let calls = 0;
    const eventPm = { eventId: 'e-pm', kind: 'round.test', commandId: 'c-pm', commitSequence: 5, target: pm, data: {} };
    const readers = activityPage.activityReaders({ instance, launch } as never, { localOwner: () => true } as never, (() => ({
      request({ after, request }: { after?: number; request: { commandId: string } }) {
        calls++;
        if (request.commandId === 'act-q') return { position: { watermark: 5 }, events: [eventPm] };
        if (calls === 1) return { position: { watermark: 4 }, events: [] };
        return { position: { watermark: 5 }, events: (after ?? 0) < 5 ? [eventPm] : [] };
      },
    })) as never);

    const sub = readers['activity.subscribe']!({
      protocolMajor: 1, method: 'activity.subscribe', commandId: 'act-pm', target: world,
      params: { afterSequence: 3, roleId: pm.roleId },
    }, {
      caller: owner, signal: new AbortController().signal, world: () => ({ get changed() { return new AbortController().signal; } }),
    } as never)[Symbol.asyncIterator]();

    try {
      const next = sub.next();
      await Promise.resolve();
      expect(calls).toBe(1);

      // speechDraft and another role's roundChanged must both be ignored without issuing a second finalReader request.
      channel.postMessage({ kind: 'speechDraft', roleId: pm.roleId });
      channel.postMessage({ kind: 'roundChanged', roleId: raw.roleId });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(calls).toBe(1);

      channel.postMessage({ kind: 'roundChanged', roleId: pm.roleId });
      await expect(next).resolves.toMatchObject({ done: false, value: eventPm });
      expect(calls).toBe(2);
    } finally {
      await sub.return?.();
      channel.close();
    }

    // Omitting roleId wakes activity.subscribe on any role's roundChanged while still ignoring speechDraft.
    const allChannel = new BroadcastChannel(launch + '/' + world.worldId);
    let allCalls = 0;
    const eventAll = { eventId: 'e-all', kind: 'round.test', commandId: 'c-all', commitSequence: 7, target: raw, data: {} };
    const worldReaderMap = worldReaders({ instance, launch } as never, { localOwner: () => true } as never, {
      finalReader: () => ({
        request({ after, request }: { after?: number; request: { commandId: string } }) {
          allCalls++;
          if (request.commandId === 'act-q') return { position: { watermark: 7 }, events: [eventAll] };
          if (allCalls === 1) return { position: { watermark: 5 }, events: [] };
          return { position: { watermark: 7 }, events: (after ?? 0) < 7 ? [eventAll] : [] };
        },
      }),
    } as never);

    const queryResult = await worldReaderMap['activity.query']!({
      protocolMajor: 1, method: 'activity.query', commandId: 'act-q', target: world, params: {},
    }, {
      caller: owner, signal: new AbortController().signal, world: () => ({ get changed() { return new AbortController().signal; } }),
    } as never)[Symbol.asyncIterator]().next();
    expect(queryResult.value).toMatchObject({ events: [eventAll] });
    expect(allCalls).toBe(1);

    allCalls = 0;
    const allSub = worldReaderMap['activity.subscribe']!({
      protocolMajor: 1, method: 'activity.subscribe', commandId: 'act-all', target: world,
      params: { afterSequence: 5 },
    }, {
      caller: owner, signal: new AbortController().signal, world: () => ({ get changed() { return new AbortController().signal; } }),
    } as never)[Symbol.asyncIterator]();

    try {
      const nextAny = allSub.next();
      await Promise.resolve();
      expect(allCalls).toBe(1);

      allChannel.postMessage({ kind: 'speechDraft', roleId: raw.roleId });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(allCalls).toBe(1);

      allChannel.postMessage({ kind: 'roundChanged', roleId: raw.roleId });
      await expect(nextAny).resolves.toMatchObject({ done: false, value: eventAll });
      expect(allCalls).toBe(2);
    } finally {
      await allSub.return?.();
      allChannel.close();
    }
  });
});
