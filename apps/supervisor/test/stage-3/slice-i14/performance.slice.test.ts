import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { sampleDeliveryTiming } from '../../stage-2/task-wire/mailbox-proof.js';
import { measureDeliveries, measureFirstPage } from './performance.js';

type QueryStatsSnapshot = {
  queryCalls: number;
  rowsReturned: number;
  rowsModified: number;
  fullScanTables: string[];
  fullIndexScanTables: string[];
  queries: unknown[];
};

type PerfLib = {
  collectDisallowedScansFromEntries(entries: unknown[]): unknown[];
  instrumentQueryStats(db: DatabaseSync): {
    snapshot(): QueryStatsSnapshot;
    restore(): void;
  };
  explainQuery(db: DatabaseSync, sql: string, params?: unknown[]): {
    rows: { detail: string }[];
    fullTableScans: string[];
    fullIndexScans: string[];
  };
};

const REPO_ROOT = fileURLToPath(new URL('../../../../..', import.meta.url));
let perfLibPromise: Promise<PerfLib> | undefined;
function loadPerfLib(): Promise<PerfLib> {
  return perfLibPromise ??= import(/* @vite-ignore */ pathToFileURL(join(REPO_ROOT, 'scripts/performance/3g/lib.mjs')).href) as Promise<PerfLib>;
}

function sampleFixedReadWork(db: DatabaseSync, perfLib: PerfLib) {
  const stats = perfLib.instrumentQueryStats(db);
  try {
    const readSnap = snapshotReader(db);
    readSnap({
      domains: [
        'organization.world',
        'organization.org',
        'organization.node',
        'organization.role',
        'organization.worker',
        'organization.relation',
      ],
    });
    const current = db.prepare("SELECT domain, id, version, value_json, commit_sequence FROM current_rows WHERE domain=? AND id=?").get('occupancy.current', 'raw') as
      | { value_json?: string }
      | undefined;
    const attemptId = current?.value_json ? (JSON.parse(String(current.value_json)) as { attemptId?: string }).attemptId : undefined;
    if (typeof attemptId === 'string') {
      db.prepare("SELECT domain, id, version, value_json, commit_sequence FROM current_rows WHERE domain=? AND id=?").get('occupancy.attempt', attemptId);
    }
    db.prepare("SELECT domain, id, version, value_json, commit_sequence FROM current_rows WHERE domain=? AND id=?").get('occupancy.dispatch', 'raw');
    db.prepare("SELECT domain, id, version, value_json, commit_sequence FROM current_rows WHERE domain=? AND id=?").get('occupancy.summary', 'raw');
    return stats.snapshot();
  } finally {
    stats.restore();
  }
}

function sampleMailboxReadWork(db: DatabaseSync, perfLib: PerfLib) {
  const stats = perfLib.instrumentQueryStats(db);
  try {
    const readSnap = snapshotReader(db);
    readSnap({
      mailbox: { roleId: 'raw', snapshotId: 'slice-work-sample', filter: {} },
    });
    return stats.snapshot();
  } finally {
    stats.restore();
  }
}

it('executes world creation, first reads, and real-process idle deliveries with bounded SQLite work and no ms gates', async () => {
  const perfLib = await loadPerfLib();
  let beforeReads!: QueryStatsSnapshot;
  let afterReads!: QueryStatsSnapshot;
  let mailboxReads!: QueryStatsSnapshot;

  const result = await sampleDeliveryTiming({
    firstPage: (client, world, root, started, written) => measureFirstPage(client, world, root, started, written),
    async deliveries(client, world, workspace, db, root, waitFor) {
      beforeReads = sampleFixedReadWork(db, perfLib);
      const timing = await measureDeliveries(client, world, workspace, db, root, 2, waitFor);
      afterReads = sampleFixedReadWork(db, perfLib);
      mailboxReads = sampleMailboxReadWork(db, perfLib);

      expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.terminalSourceId' IS NOT NULL").get()!.n).toBe(3);
      expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='execution.send'").get()!.n).toBe(3);
      expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='budget.permitUse'").get()!.n).toBe(3);
      expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='conversations.delivery' AND value_json->>'$.status'<>'consumed'").get()!.n).toBe(0);
      expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='wakeups.mail' AND value_json->>'$.status'='pending'").get()!.n).toBe(0);

      const wakePlan = perfLib.explainQuery(db, "SELECT id, value_json FROM current_rows WHERE domain='wakeups.mail' AND value_json->>'$.status'='pending'");
      expect(wakePlan.rows.map(row => row.detail).join(' | ')).toContain('wakeups_mail_pending');
      expect(wakePlan.fullTableScans).toEqual([]);

      return timing;
    },
  });

  expect(result.page.reads).toHaveLength(5);
  expect([result.deliveries.warmup, ...result.deliveries.hot]).toHaveLength(3);
  for (const delivery of [result.deliveries.warmup, ...result.deliveries.hot]) {
    expect(delivery.attemptId).toBeTruthy();
    expect(delivery.stdinWrittenMs).toBeGreaterThanOrEqual(delivery.receivedMs);
  }
  const { processes } = result.deliveries;
  const pids = [processes.vendor, processes.proxy, processes.vendorParent, ...processes.hosts];
  for (const pid of pids) {
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
  }

  expect(perfLib.collectDisallowedScansFromEntries(beforeReads.queries)).toEqual([]);
  expect(perfLib.collectDisallowedScansFromEntries(afterReads.queries)).toEqual([]);
  expect(perfLib.collectDisallowedScansFromEntries(mailboxReads.queries)).toEqual([]);
  expect(beforeReads.rowsModified).toBe(0);
  expect(afterReads.rowsModified).toBe(0);
  expect(mailboxReads.rowsModified).toBe(0);
  // Before deliveries, occupancy.attempt doesn't exist yet (4 fixed queries); after deliveries, active attempt adds 1 PK lookup (<= 5).
  expect(beforeReads.queryCalls).toBeLessThanOrEqual(6);
  expect(afterReads.queryCalls).toBeLessThanOrEqual(6);
  expect(mailboxReads.queryCalls).toBeGreaterThan(0);

  // Record-only timing observation; milliseconds never fail or gate pass/fail here.
  const firstReadMs = Math.max(...result.page.reads.map((read: { returnedMs: number }) => read.returnedMs)) - result.page.startedMs;
  const deliveryMs = [result.deliveries.warmup, ...result.deliveries.hot].map(d => d.stdinWrittenMs - d.receivedMs);
  console.info('Work & record-only timing sample:', JSON.stringify({
    fixedReadsBefore: beforeReads.queryCalls,
    fixedReadsAfter: afterReads.queryCalls,
    mailboxReadsAfter: mailboxReads.queryCalls,
    firstReadMs,
    deliveryMs,
    firstPageSegments: result.page.segments,
  }));
  expect(existsSync(join(REPO_ROOT, 'apps/supervisor/target/src/main.js'))).toBe(true);
}, 30_000);
