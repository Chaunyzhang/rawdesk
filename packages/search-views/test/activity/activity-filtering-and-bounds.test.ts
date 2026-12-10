import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type {
  ActivityEvent, ActivitySnapshot, InstanceAddress, MessageAuthor, QueryActivityParams, RoleAddress,
} from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { activitySnapshot, readRoleActivity } from '../../src/role-activity.js';

const instance: InstanceAddress = { deviceId: 'host', instanceId: 'engine' };
const world = { ...instance, worldId: 'w-bounds' };
const ownerViewer = { author: { ...world, kind: 'owner' as const, subjectId: 'owner' }, trustedOwner: true };
const pmRole: RoleAddress = { ...world, roleId: 'pm' };
const devRole: RoleAddress = { ...world, roleId: 'dev' };
const outsiderViewer = { author: { ...world, kind: 'role' as const, subjectId: 'qa' } };
const roleIds = ['raw', 'pm', 'dev', 'qa', 'ops'] as const;
const workspace = { ownerDeviceId: instance.deviceId, rootId: 'repo', relativePath: '.' };

function change(domain: string, id: string, value: Record<string, unknown>, expectedVersion = 0) {
  return { ref: { domain, id }, expectedVersion, next: { version: expectedVersion + 1, value } };
}

function buildWorldFixture() {
  const db = openWorldDatabase({ path: ':memory:', world });
  const writer = worldTransactions(db, world);
  const caller = { source: world, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  let seq = 0;

  function commit(events: Omit<ActivityEvent, 'commitSequence' | 'commandId'>[], rows: ReturnType<typeof change>[] = []) {
    const commandId = `cmd-${++seq}`;
    return writer.commit({ target: world, commandId, method: 'fixture', protocolMajor: 1, params: {} }, caller, tx => {
      tx.apply({
        ...(rows.length && { rows }),
        events: events.map(e => ({ ...e, commandId })),
      });
      return { commandId, status: 'applied' as const, commitSequence: tx.commitSequence, result: {} };
    });
  }

  commit([
    { eventId: 'org-created', kind: 'organization.created', target: world, data: { note: 'init', roles: roleIds } },
  ], roleIds.flatMap(id => [
    change('organization.role', id, {
      displayName: id,
      description: `${id} `.repeat(120),
    }),
    change('organization.worker', id, {
      role: { ...world, roleId: id }, scope: 'node', worldId: world.worldId, scopeId: 'main', version: 1, archived: false,
    }),
  ]).concat([
    change('workspaces.worktree', 'checkout', {
      worktreeId: 'checkout',
      worker: devRole,
      state: 'active',
      version: 1,
      holder: world,
      repository: { workspace },
      checkout: { workspace, volumeId: 'vol', fileId: 'dir' },
    }),
  ]));

  const summaryKinds = [
    'organization.changed',
    'assignments.dispatched',
    'assignments.delivered',
    'round.dispatch',
    'occupancy.placement',
    'occupancy.closed',
    'occupancy.interrupt',
    'conversation.sent',
    'budget.settled',
  ] as const;
  const noisyKinds = [
    'budget.reserved',
    'budget.usage',
    'budget.released',
    'conversations.roundDelivery',
  ] as const;

  const summaryIds: string[] = ['org-created'];
  const usageIds: string[] = [];
  const allIds: string[] = ['org-created'];

  for (let round = 1; round <= 7; round += 1) {
    const target = round % 2 === 0 ? devRole : pmRole;
    const sKind = summaryKinds[round % summaryKinds.length]!;
    const sId = `summary-${round}`;
    summaryIds.push(sId);
    allIds.push(sId);
    commit([
      {
        eventId: sId,
        kind: sKind,
        target,
        data: { round, kind: sKind, role: target.roleId, summary: `round ${round} step `.repeat(10) },
      },
    ]);

    for (let j = 0; j < 12; j += 1) {
      const nKind = noisyKinds[(round + j) % noisyKinds.length]!;
      const nId = `noisy-${round}-${j}`;
      allIds.push(nId);
      if (nKind === 'budget.usage') usageIds.push(nId);
      commit([
        {
          eventId: nId,
          kind: nKind,
          target,
          data: { round, step: j, nKind, detail: `telemetry-${round}-${j}-`.repeat(18) },
        },
      ]);
    }
  }

  return { db, writer, commit, summaryIds, usageIds, allIds, close: () => db.close() };
}

it('validates QueryActivityParams schema extensions and preserves unfiltered page-1 behavior', () => {
  const f = buildWorldFixture();
  try {
    const validateParams = getValidator('#/definitions/QueryActivityParams');
    const validateSnapshot = getValidator('#/definitions/ActivitySnapshot');

    expect(validateParams({ limit: 20, excludeKinds: [], includeRoleSnapshots: false, maxBytes: 16000 } satisfies QueryActivityParams)).toBe(true);
    expect(validateParams({ kinds: ['round.dispatch'] })).toBe(true);
    expect(validateParams({ limit: 0 })).toBe(false);
    expect(validateParams({ limit: 101 })).toBe(false);
    expect(validateParams({ maxBytes: 2047 })).toBe(false);
    expect(validateParams({ kinds: [] })).toBe(false);

    const unfiltered = activitySnapshot(readRoleActivity(f.db, ownerViewer, {
      scope: { world },
      snapshotId: 'ui-default',
      connectionGeneration: 1,
    }));
    expect(validateSnapshot(unfiltered)).toBe(true);
    const roleSnaps = unfiltered.events.filter(e => e.kind === 'activity.roleSnapshot');
    const timeline = unfiltered.events.filter(e => e.kind !== 'activity.roleSnapshot');
    expect(roleSnaps).toHaveLength(5);
    expect(timeline.length).toBe(f.allIds.length);
  } finally {
    f.close();
  }
});

it('filters event kinds, respects limit and cursor pagination cleanly, and exposes role snapshots on demand', () => {
  const f = buildWorldFixture();
  try {
    const validateSnapshot = getValidator('#/definitions/ActivitySnapshot');
    const defaultExclude = [
      'budget.usage',
      'budget.reserved',
      'budget.released',
      'conversations.roundDelivery',
    ];

    // Summary view across small pages collects every summary event without gaps/duplicates or roleSnapshots.
    const collectedSummary: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const snap = activitySnapshot(readRoleActivity(f.db, ownerViewer, {
        scope: { world },
        snapshotId: 'summary-view',
        connectionGeneration: 1,
        limit: 3,
        excludeKinds: defaultExclude,
        includeRoleSnapshots: false,
        maxBytes: 16000,
        ...(cursor && { cursor }),
      }));
      expect(validateSnapshot(snap)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(16000);
      expect(snap.events.every(e => e.kind !== 'activity.roleSnapshot' && !defaultExclude.includes(e.kind))).toBe(true);
      expect(snap.events.length).toBeLessThanOrEqual(3);
      collectedSummary.push(...snap.events.map(e => e.eventId));
      cursor = snap.position.nextCursor;
      pages += 1;
      if (!cursor) {
        expect(snap.position.complete).toBe(pages === 1);
      }
    } while (cursor);
    expect(new Set(collectedSummary).size).toBe(f.summaryIds.length);
    expect(collectedSummary.sort()).toEqual([...f.summaryIds].sort());

    // Kinds-only fetch for budget.usage pages through all usage events cleanly.
    const collectedUsage: string[] = [];
    let usageCursor: string | undefined;
    do {
      const snap = activitySnapshot(readRoleActivity(f.db, ownerViewer, {
        scope: { world },
        snapshotId: 'usage-only',
        connectionGeneration: 1,
        limit: 5,
        kinds: ['budget.usage'],
        includeRoleSnapshots: false,
        maxBytes: 16000,
        ...(usageCursor && { cursor: usageCursor }),
      }));
      expect(validateSnapshot(snap)).toBe(true);
      expect(snap.events.every(e => e.kind === 'budget.usage')).toBe(true);
      collectedUsage.push(...snap.events.map(e => e.eventId));
      usageCursor = snap.position.nextCursor;
    } while (usageCursor);
    expect(new Set(collectedUsage).size).toBe(f.usageIds.length);
    expect(collectedUsage.sort()).toEqual([...f.usageIds].sort());

    // Role-snapshot-only query includes only snapshots on page 1, respecting limit and maxBytes.
    const roleOnly = activitySnapshot(readRoleActivity(f.db, ownerViewer, {
      scope: { world },
      snapshotId: 'roles-only',
      connectionGeneration: 1,
      kinds: ['activity.roleSnapshot'],
      limit: 2,
    }));
    expect(roleOnly.events).toHaveLength(2);
    expect(roleOnly.events.every(e => e.kind === 'activity.roleSnapshot')).toBe(true);
    expect(roleOnly.position.complete).toBe(false);
    expect(roleOnly.position.nextCursor).toBeUndefined();
  } finally {
    f.close();
  }
});

it('truncates cleanly at entry boundaries under tight maxBytes, compacts oversized single events, and keeps role snapshots bounded', () => {
  const f = buildWorldFixture();
  try {
    // Commit an oversized timeline event (> 20 KB) so even a single event exceeds maxBytes=4096.
    f.commit([
      {
        eventId: 'giant-org-change',
        kind: 'organization.changed',
        target: world,
        data: { note: 'huge-change', blob: 'x'.repeat(22000), count: 42 },
      },
    ]);

    const seenTimelineIds: string[] = [];
    let cursor: string | undefined;
    let giantCompactFound = false;
    do {
      const snap = activitySnapshot(readRoleActivity(f.db, ownerViewer, {
        scope: { world },
        snapshotId: 'tight-bytes',
        connectionGeneration: 1,
        limit: 50,
        excludeKinds: ['budget.usage', 'budget.reserved', 'budget.released', 'conversations.roundDelivery'],
        includeRoleSnapshots: false,
        maxBytes: 4096,
        ...(cursor && { cursor }),
      }));
      expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThanOrEqual(4096);
      expect(snap.events.length).toBeGreaterThan(0);
      for (const ev of snap.events) {
        if (ev.eventId === 'giant-org-change') {
          expect(ev.data).toMatchObject({ _truncated: true, count: 42 });
          expect(Number(ev.data.originalBytes)).toBeGreaterThan(20000);
          giantCompactFound = true;
        }
        seenTimelineIds.push(ev.eventId);
      }
      cursor = snap.position.nextCursor;
    } while (cursor);

    expect(giantCompactFound).toBe(true);
    expect(new Set(seenTimelineIds).size).toBe(f.summaryIds.length + 1);
    expect(seenTimelineIds).toContain('org-created');

    // Explicit includeRoleSnapshots with tight maxBytes keeps total JSON <= maxBytes and reserves space for nextCursor progress.
    const withRoles = activitySnapshot(readRoleActivity(f.db, ownerViewer, {
      scope: { world },
      snapshotId: 'roles-bounded',
      connectionGeneration: 1,
      includeRoleSnapshots: true,
      maxBytes: 4096,
      limit: 20,
    }));
    expect(Buffer.byteLength(JSON.stringify(withRoles))).toBeLessThanOrEqual(4096);
    expect(withRoles.events.some(e => e.kind !== 'activity.roleSnapshot')).toBe(true);
    expect(withRoles.position.nextCursor).toBeDefined();
    expect(withRoles.position.complete).toBe(false);
  } finally {
    f.close();
  }
});

it('preserves blind visibility and avoids full table scans in SQLite query plans when filtering kinds', () => {
  const f = buildWorldFixture();
  try {
    // Hidden subagent/source event plus a visible event after it.
    const secretSource = { holder: world, sourceId: 'priv-action', round: { role: devRole, attemptId: 'att-1', sessionId: 's-1', occupancyGeneration: 1 } };
    f.commit([
      { eventId: 'secret-ev', kind: 'round.dispatch', target: devRole, data: { originalAction: secretSource } },
    ], [
      change('conversations.blindReply', 'sealed-reply', {
        conversationId: 'blind/pm',
        replyId: 'sealed-reply',
        memberVersion: 1,
        body: 'sealed reply',
        author: { ...world, kind: 'role', subjectId: 'pm' },
        collector: { ...world, kind: 'role', subjectId: 'dev' },
        sourceRefs: [secretSource],
        receipt: { commandId: 'priv-cmd', commitSequence: 1 },
      }),
      change('execution.finalEvidence', 'priv-action', {
        ...secretSource, kind: 'action', occurredAtMs: 100, body: 'priv-action',
        scope: 'node', worldId: world.worldId, scopeId: 'main', commandId: 'priv-cmd', causeId: 'origin', settingsVersion: 'v1',
      }),
      change('memory.roundSource', 'priv-action', {
        ...secretSource, scope: 'node', worldId: world.worldId, scopeId: 'main',
        commandId: 'priv-cmd', causeId: 'origin', settingsVersion: 'v1',
      }),
    ]);
    f.commit([
      { eventId: 'public-ev', kind: 'round.dispatch', target: pmRole, data: { visible: true } },
    ]);

    const plans: string[] = [];
    const origPrepare = f.db.prepare.bind(f.db);
    (f.db as unknown as { prepare: DatabaseSync['prepare'] }).prepare = ((sql: string) => {
      if (sql.includes("e.event_json ->> '$.kind'")) {
        const rows = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>;
        plans.push(rows.map(r => r.detail).join(' | '));
      }
      return origPrepare(sql);
    }) as DatabaseSync['prepare'];

    for (const readOpts of [
      { scope: { world }, kinds: ['round.dispatch'] as const },
      { scope: { world }, excludeKinds: ['budget.usage', 'conversations.roundDelivery'] as const },
      { scope: { world, roleId: pmRole.roleId }, kinds: ['round.dispatch'] as const },
      { scope: { world, roleId: pmRole.roleId }, excludeKinds: ['budget.usage'] as const },
    ]) {
      readRoleActivity(f.db, outsiderViewer, {
        ...readOpts,
        snapshotId: 'plan-check',
        connectionGeneration: 1,
        includeRoleSnapshots: false,
        limit: 20,
        maxBytes: 16000,
      });
    }

    const outsiderSnap = activitySnapshot(readRoleActivity(f.db, outsiderViewer, {
      scope: { world },
      snapshotId: 'blind-filter',
      connectionGeneration: 1,
      kinds: ['round.dispatch'],
      includeRoleSnapshots: false,
      limit: 20,
      maxBytes: 16000,
    }));

    expect(plans.length).toBeGreaterThanOrEqual(4);
    for (const plan of plans) {
      expect(plan).not.toMatch(/\bSCAN\s+(?:e|ae|are|events|activity_events|activity_role_events)\b|USE TEMP B-TREE/);
    }
    expect(outsiderSnap.events.some(e => e.eventId === 'secret-ev')).toBe(false);
    expect(outsiderSnap.events.some(e => e.eventId === 'public-ev')).toBe(true);
  } finally {
    f.close();
  }
});
