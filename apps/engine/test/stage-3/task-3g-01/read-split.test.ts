import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { issueSessionToken, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { worldAddressFor } from '@rawdesk/organization/preset';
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
  const role = (roleId: string) => ({ ...world, roleId });
  const author = (kind: 'owner' | 'role', subjectId: string) => ({ ...world, kind, subjectId });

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
  for (const id of ['ceo', 'pm', 'leader', 'worker']) {
    const issued = issueSessionToken({
      role: role(id), execution: instance, businessId: 'business', occupancyGeneration: 1,
      sessionId: 'sess-' + id, tree: { treeId: 'tree-' + id, launchId: 'launch-' + id, treeGeneration: 1 },
    });
    secrets[id] = issued.secret;
    const digest = sessionDigest(issued.secret);
    writer.commit({ protocolMajor: 1, commandId: 'tok-' + id, method: 'fixture.token', target: world, params: {} }, owner, tx => {
      tx.apply(assignOccupant(tx, role(id), {
        execution: instance, businessId: 'business', accountRef: 'acc-1', accountConfigVersion: '1',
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
    conversationId: 'jury', members: ['ceo', 'pm', 'leader'].map(s => author('role', s)), collector: author('role', 'pm'),
  });
  exec('send-plain', 'conversation.send', world, { messageId: 'm-plain', recipients: [role('pm')], body: '直聊消息' }, callers.ceo!);
  exec('send-group', 'conversation.send', world, { kind: 'post', conversationId: 'jury', messageId: 'm-group', mentions: [role('pm')], body: '群消息' }, callers.ceo!);
  exec('disp-1', 'assignments.dispatch', role('ceo'), {
    workspace, businessId: 'business', conversationId: 'jury', messageId: 'm-disp', offeredTo: role('pm'), body: '派单正文',
  }, callers.ceo!);

  const assnRow = db.prepare("SELECT id FROM current_rows WHERE domain='assignments.assignment' LIMIT 1").get()!;
  const assignmentId = String(assnRow.id);
  exec('claim-1', 'assignments.claim', role('pm'), { assignmentId }, callers.pm!, { expectedVersion: 1 });
  exec('send-blind', 'conversation.send', world, { kind: 'blindReply', conversationId: 'jury', replyId: 'blind-1', body: '私密打分' }, callers.ceo!);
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
    const ceoViewer = { author: author('role', 'ceo'), trustedOwner: false };
    const pmViewer = { author: author('role', 'pm'), trustedOwner: false };
    const leaderViewer = { author: author('role', 'leader'), trustedOwner: false };
    const outsiderViewer = { author: author('role', 'worker'), trustedOwner: false };
    const ownerViewer = { author: author('owner', 'owner'), trustedOwner: true };

    expect(sourceVisibility.readBlindReply(db, ceoViewer, 'jury', 'blind-1')?.body).toBe('私密打分');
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
    const wholeMailbox = snap({ mailbox: { roleId: 'pm', after: 0 } });
    const convMailbox = snap({ mailbox: { roleId: 'pm', conversationId: 'jury', after: 0 } });
    expect(wholeMailbox.rows.length).toBeGreaterThan(convMailbox.rows.length);
    expect(convMailbox.rows.some(r => r.ref.domain === 'conversations.message' && r.ref.id === 'm-group')).toBe(true);

    const incEmpty = snap({ mailbox: { roleId: 'pm', conversationId: 'jury', after: wholeMailbox.watermark } });
    expect(incEmpty.rows).toEqual([]);

    const delivConv = snap({ deliveryStatus: { role: role('pm'), lookup: { conversationId: 'jury' } } });
    const delivCmd = snap({ deliveryStatus: { role: role('pm'), lookup: { commandId: 'send-group' } } });
    expect(delivConv.rows.map(r => r.ref)).toEqual([
      { domain: 'conversations.roundDelivery', id: '["m-group","pm"]' },
      { domain: 'conversations.correction', id: 'm-group' },
    ]);
    expect(delivCmd.rows).toEqual(delivConv.rows);
    expect(snap({ deliveryStatus: { role: role('ceo'), lookup: { conversationId: 'jury' } } }).rows).toEqual([]);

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

    const actLeaderCeo = worldViews.readWorldActivity(db, world, {
      request: { protocolMajor: 1, commandId: 'act-s', method: 'activity.subscribe', target: world, params: { roleId: 'ceo', afterSequence: 0 } },
      caller: callers.leader!, trustedOwner: false, after: 0,
    }, { connectionGeneration: 1 });
    expect(actLeaderCeo.events.length).toBeGreaterThan(0);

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
  });
});
