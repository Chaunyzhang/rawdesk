import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const PERF_3G_DIR = join(REPO_ROOT, 'scripts/performance/3g');

async function importLib() {
  return import(/* @vite-ignore */ pathToFileURL(join(PERF_3G_DIR, 'lib.mjs')).href);
}

describe('stage-3g work-amount verdict criteria (task-perf4)', () => {
  function makeStats({
    calls = 10,
    returned = 10,
    modified = 0,
    fullTableScans = [],
    fullIndexScans = [],
    sql = 'SELECT 1 FROM current_rows WHERE domain=? AND id=?',
  }: {
    calls?: number;
    returned?: number;
    modified?: number;
    fullTableScans?: Array<string | { table: string; detail: string }>;
    fullIndexScans?: Array<string | { table: string; detail: string }>;
    sql?: string;
  } = {}) {
    return {
      queryCalls: calls,
      rowsReturned: returned,
      rowsModified: modified,
      fullScanTables: fullTableScans.map(s => (typeof s === 'string' ? s : s.table)),
      fullIndexScanTables: fullIndexScans.map(s => (typeof s === 'string' ? s : s.table)),
      fullIndexScanQueryCount: fullIndexScans.length,
      hasFullIndexScan: fullIndexScans.length > 0,
      estimatedFullScanRowsVisited: 0,
      queries: [
        {
          sqlPreview: sql,
          calls,
          rowsReturned: returned,
          rowsModified: modified,
          totalTimeMs: 0.2,
          hasFullTableScan: fullTableScans.length > 0,
          fullTableScans: fullTableScans.map(s => (typeof s === 'string' ? { table: s, detail: `SCAN ${s}` } : s)),
          hasFullIndexScan: fullIndexScans.length > 0,
          fullIndexScans: fullIndexScans.map(s => (typeof s === 'string' ? { table: s, detail: `SCAN ${s} USING INDEX idx` } : s)),
          planDetails: [
            ...(fullTableScans.length === 0 && fullIndexScans.length === 0 ? ['SEARCH current_rows USING PRIMARY KEY'] : []),
            ...fullTableScans.map(s => (typeof s === 'string' ? `SCAN ${s}` : s.detail)),
            ...fullIndexScans.map(s => (typeof s === 'string' ? `SCAN ${s} USING INDEX idx` : s.detail)),
          ],
        },
      ],
    };
  }

  function makeSyntheticRun(tier: string, op: string): Record<string, any> {
    const rolesCount = Number(tier.split('-')[1]);
    const is100k = tier.startsWith('100k-');
    const baseLat = is100k ? 1.5 : 1.0;

    let summary: Record<string, any> = {};
    let returned = 20;
    let calls = 20;
    if (op === 'read_owner_ceo' || op === 'read_group0' || op === 'read_whole_mailbox' || op === 'catchup_cold_subscribe') {
      summary = { entries: 100, deliveries: 0 };
      returned = 100;
    } else if (op === 'catchup_gap50_scoped' || op === 'catchup_gap50_whole') {
      summary = { entries: 50, deliveries: 10 };
      returned = 60;
    } else if (op === 'activity_ceo' || op === 'activity_world' || op === 'catchup_cold_activity') {
      summary = { roleSnapshots: op === 'activity_world' ? rolesCount : 1, events: 100 + (op === 'activity_world' ? rolesCount : 1) };
      returned = summary.events;
    } else if (op === 'inbox_list') {
      summary = { items: 100, complete: false };
      returned = 100;
    } else if (op === 'system_messages') {
      summary = { messages: 4, complete: true };
      returned = 4;
    }

    const run: Record<string, any> = {
      tier,
      op,
      counts: { msgCount: is100k ? 100000 : 1000, roleCount: rolesCount },
      timingMs: { n: 20, min: baseLat, p50: baseLat, p95: baseLat + 0.5, p99: baseLat + 1, max: baseLat + 2, mean: baseLat },
      timingMsRaw: { n: 20, min: baseLat, p50: baseLat, p95: baseLat + 0.5, p99: baseLat + 1, max: baseLat + 2, mean: baseLat },
      rawTimingsMs: [baseLat, baseLat + 2],
      rawTimingsMsRaw: [baseLat, baseLat + 2],
      coldProbe: { timingMs: { max: baseLat + 2 }, timingMsRaw: { max: baseLat + 2 }, rawTimingsMsRaw: [baseLat + 2] },
      memory: { maxRssMB: 120, maxRssMBRaw: 120, peakHeapUsedMB: 30, peakHeapUsedMBRaw: 30 },
      queryStats: makeStats({ calls, returned, modified: 0 }),
      resultSummary: summary,
    };

    const seg = {
      waitLockMsRaw: { n: 20, p50: 0.01, p95: 0.02 },
      sqlMsRaw: { n: 20, p50: 0.4, p95: 0.45 },
      fsyncMsRaw: { n: 20, p50: 2.5, p95: 3.5 },
      totalMsRaw: { n: 20, p50: 3, p95: 4 },
    };

    if (op === 'wake') {
      const sub = { n: 20, min: 0.4, p50: 0.4, p95: 0.6, p99: 0.6, max: 0.7, mean: 0.4 };
      run.subMetricsRaw = {
        tx_recoverWakeWork: sub,
        tx_conversation_send: { ...sub, p50: 3, p95: 4 },
        tx_execution_prepare: { ...sub, p50: 4, p95: 6 },
        tx_session_issue: { ...sub, p50: 2, p95: 3 },
        tx_driver_consumed: { ...sub, p50: 3, p95: 5 },
        tx_driver_terminal: { ...sub, p50: 3, p95: 5 },
      };
      run.writerSegments = {
        'conversation.send': seg,
        'execution.prepare': seg,
        'session.issue': seg,
        'driver.consumed': seg,
        'driver.terminal': seg,
      };
      run.txQueryStats = {
        'conversation.send': makeStats({ calls: 20, returned: 5, modified: 10 }),
        'execution.prepare': makeStats({ calls: 30, returned: 12, modified: 8 }),
        'session.issue': makeStats({ calls: 6, returned: 1, modified: 3 }),
        'driver.consumed': makeStats({ calls: 25, returned: 10, modified: 6 }),
        'driver.terminal': makeStats({ calls: 28, returned: 12, modified: 9 }),
      };
      run.queryStats = makeStats({ calls: 110, returned: 40, modified: 36 });
    } else if (op.startsWith('subscribe_push_')) {
      run.subMetricsRaw = { tx_conversation_send: { n: 20, p50: 3, p95: 4 } };
      run.writerSegments = { 'conversation.send': seg };
      run.txQueryStats = { 'conversation.send': makeStats({ calls: 20, returned: 5, modified: 10 }) };
    } else if (op === 'envelope_delete') {
      run.subMetricsRaw = { tx_envelope_delete: { n: 20, p50: 3, p95: 4 } };
      run.writerSegments = { 'envelope.delete': seg };
      run.txQueryStats = { 'envelope.delete': makeStats({ calls: 18, returned: 6, modified: 9 }) };
      run.queryStats = run.txQueryStats['envelope.delete'];
    }
    return run;
  }

  function buildFullReport(lib: any) {
    const runs: Array<Record<string, any>> = [];
    for (const tier of lib.STANDARD_TIERS as string[]) {
      for (const op of Object.keys(lib.CONTRACT_THRESHOLDS.ops)) {
        runs.push(makeSyntheticRun(tier, op));
      }
    }
    return {
      identity: { verifiedBefore: true, verifiedAfter: true, beforeDigest: 'aa', afterDigest: 'aa', expectedRevision: 'a'.repeat(40), revisionMatch: true },
      equivalence: { allExact: true, mismatchCount: 0 },
      explain: {
        tiers: (lib.STANDARD_TIERS as string[]).map(tier => ({
          tier,
          queryCount: 1,
          queries: [{ name: '1. check', planDetails: ['SEARCH current_rows USING PRIMARY KEY'] }] as Array<{ name: string; sql?: string; planDetails: string[] }>,
        })),
      },
      runs,
    };
  }

  const findRun = (report: { runs: Array<Record<string, any>> }, tier: string, op: string): Record<string, any> => {
    const hit = report.runs.find(r => r.tier === tier && r.op === op);
    if (!hit) throw new Error(`Missing synthetic run ${tier}::${op}`);
    return hit;
  };

  it('treats millisecond reference breaches as record-only warnings/markers and never failures', async () => {
    const lib = await importLib();
    const report = buildFullReport(lib);
    findRun(report, '1k-5', 'system_messages').timingMsRaw.p50 = 18.4;
    findRun(report, '100k-5', 'read_owner_ceo').coldProbe = null;
    findRun(report, '100k-5', 'read_owner_ceo').rawTimingsMsRaw = [412.5];
    findRun(report, '100k-5', 'read_owner_ceo').timingMsRaw.p95 = 350;
    findRun(report, '100k-5', 'wake').timingMsRaw.p50 = 120;
    findRun(report, '100k-5', 'wake').writerSegments['execution.prepare'].sqlMsRaw.p95 = 9.5;
    findRun(report, '100k-5', 'subscribe_push_relevant').timingMsRaw.p95 = 25;

    const verdict = lib.evaluateStage3gVerdict(report, { requireAllStandardTiers: true });
    expect(verdict.passed).toBe(true);
    expect(verdict.failureCount).toBe(0);
    expect(verdict.warningCount).toBeGreaterThan(0);
    expect(verdict.timingMarkerCount).toBeGreaterThan(0);
    expect(verdict.warnings.join('\n')).toMatch(/record-only/);
  });

  it('fails when 100k statement/row/modification counts exceed 1k for reads or any of the 6 write tx types', async () => {
    const lib = await importLib();

    const badReadCalls = buildFullReport(lib);
    findRun(badReadCalls, '100k-5', 'read_owner_ceo').queryStats.queryCalls += 1;
    const v1 = lib.evaluateStage3gVerdict(badReadCalls);
    expect(v1.passed).toBe(false);
    expect(v1.failures.join('\n')).toMatch(/growth-5::read_owner_ceo queryCalls=.*exceeded 1k/);

    for (const [hostOp, txOp] of [
      ['wake', 'conversation.send'],
      ['wake', 'execution.prepare'],
      ['wake', 'session.issue'],
      ['wake', 'driver.consumed'],
      ['wake', 'driver.terminal'],
      ['envelope_delete', 'envelope.delete'],
    ] as const) {
      const badTx = buildFullReport(lib);
      findRun(badTx, '100k-50', hostOp).txQueryStats[txOp].queryCalls += 1;
      const vt = lib.evaluateStage3gVerdict(badTx);
      expect(vt.passed, txOp).toBe(false);
      expect(vt.failures.join('\n')).toContain(`growth-50::${hostOp}#${txOp} queryCalls=`);

      const badMod = buildFullReport(lib);
      findRun(badMod, '100k-50', hostOp).txQueryStats[txOp].rowsModified += 1;
      expect(lib.evaluateStage3gVerdict(badMod).passed, `${txOp} mod`).toBe(false);
    }
  });

  it('fails on scanning growing tables/indexes (including mail_completion_reviews) and allows whitelisted non-growing tables', async () => {
    const lib = await importLib();

    // Whitelisted non-growing tables + O(1) SELECT 1 ... LIMIT 1 covering index probe -> PASS
    const whitelisted = buildFullReport(lib);
    findRun(whitelisted, '100k-5', 'wake').txQueryStats['execution.prepare'] = makeStats({
      calls: 30,
      returned: 12,
      modified: 8,
      fullTableScans: [{ table: 'world_state', detail: 'SCAN world_state' }],
      fullIndexScans: [{ table: 'memory_pending_sources', detail: 'SCAN memory_pending_sources USING COVERING INDEX memory_pending_sources_record' }],
      sql: 'SELECT commit_sequence FROM world_state',
    });
    findRun(whitelisted, '100k-5', 'read_owner_ceo').queryStats = makeStats({
      calls: 20,
      returned: 100,
      modified: 0,
      fullIndexScans: [{ table: 'memory_blind_originals', detail: 'SCAN memory_blind_originals USING COVERING INDEX sqlite_autoindex_memory_blind_originals_1' }],
      sql: 'SELECT 1 FROM memory_blind_originals LIMIT 1',
    });
    expect(lib.evaluateStage3gVerdict(whitelisted).passed).toBe(true);

    // Non-whitelisted growing table (mail_completion_reviews / current_rows) -> FAIL
    const reviewScan = buildFullReport(lib);
    findRun(reviewScan, '1k-5', 'envelope_delete').txQueryStats['envelope.delete'] = makeStats({
      calls: 18,
      returned: 6,
      modified: 9,
      fullTableScans: [{ table: 'mail_completion_reviews', detail: 'SCAN mail_completion_reviews' }],
      sql: 'SELECT message_id FROM mail_completion_reviews LIMIT 100',
    });
    const vr = lib.evaluateStage3gVerdict(reviewScan);
    expect(vr.passed).toBe(false);
    expect(vr.failures.join('\n')).toMatch(/mail_completion_reviews/);

    // Growing index scan (outbox_attempt_open / full events query) -> FAIL
    const indexScan = buildFullReport(lib);
    indexScan.explain.tiers[0]!.queries[0] = {
      name: '6. outbox scan',
      sql: 'SELECT a.id FROM outbox action JOIN current_rows a ON a.id=action.payload_json',
      planDetails: ['SCAN action USING INDEX outbox_attempt_open'],
    };
    const vi = lib.evaluateStage3gVerdict(indexScan);
    expect(vi.passed).toBe(false);
    expect(vi.failures.join('\n')).toMatch(/outbox_attempt_open|outbox/);
  });

  it('enforces paged/batched row bounds using code-proven metadata constants and inbox/system reference comparison', async () => {
    const lib = await importLib();

    const exactBound = buildFullReport(lib);
    findRun(exactBound, '1k-5', 'read_owner_ceo').queryStats.rowsReturned = 100 + lib.PAGED_READ_METADATA_ROWS.chatPage;
    findRun(exactBound, '100k-5', 'read_owner_ceo').queryStats.rowsReturned = 100 + lib.PAGED_READ_METADATA_ROWS.chatPage;
    expect(lib.evaluateStage3gVerdict(exactBound).passed).toBe(true);

    const overBound = buildFullReport(lib);
    findRun(overBound, '1k-5', 'inbox_list').queryStats.rowsReturned = 100 + lib.PAGED_READ_METADATA_ROWS.inboxPage + 1;
    findRun(overBound, '100k-5', 'inbox_list').queryStats.rowsReturned = 100 + lib.PAGED_READ_METADATA_ROWS.inboxPage + 1;
    const vp = lib.evaluateStage3gVerdict(overBound);
    expect(vp.passed).toBe(false);
    expect(vp.failures.join('\n')).toMatch(/1k-5::inbox_list paged rowsReturned=113 exceeded output\(100\)\+metadata\(12\)=112/);

    // inbox_list / system_messages stmt/row > reference fails; memory > 1.2x fails; 1.5x memory growth fails
    const ref = buildFullReport(lib);
    const cand = buildFullReport(lib);
    findRun(cand, '1k-5', 'system_messages').queryStats.queryCalls = 21;
    findRun(ref, '1k-5', 'system_messages').queryStats.queryCalls = 20;
    const vRef = lib.evaluateStage3gVerdict(cand, { referenceReport: ref });
    expect(vRef.passed).toBe(false);
    expect(vRef.failures.join('\n')).toMatch(/1k-5::system_messages queryCalls=21 exceeded reference 20/);

    const badMem = buildFullReport(lib);
    findRun(badMem, '100k-5', 'read_group0').memory.maxRssMBRaw = 190;
    expect(lib.evaluateStage3gVerdict(badMem).failures.join('\n')).toMatch(/growth-5::read_group0 maxRSS=190MB exceeded 1\.5x1k cap 180MB/);
  });

  it('skips ms checks on machineBusy cells while still enforcing work amount and query plans', async () => {
    const lib = await importLib();
    const busyOk = buildFullReport(lib);
    const busyRun = findRun(busyOk, '100k-5', 'wake');
    busyRun.machineBusy = true;
    busyRun.machineBusyLabel = '机器忙';
    busyRun.timingMs = null;
    busyRun.timingMsRaw = null;
    busyRun.rawTimingsMs = [];
    busyRun.rawTimingsMsRaw = [];
    busyRun.coldProbe = null;
    delete busyRun.subMetricsRaw;
    delete busyRun.writerSegments;

    const vBusy = lib.evaluateStage3gVerdict(busyOk, { requireAllStandardTiers: true });
    expect(vBusy.passed).toBe(true);
    expect(vBusy.warnings.join('\n')).toMatch(/机器忙/);

    // Same machineBusy cell MUST still fail if work increases or table is scanned
    const busyOverWork = buildFullReport(lib);
    const busyOverRun = findRun(busyOverWork, '100k-5', 'wake');
    busyOverRun.machineBusy = true;
    busyOverRun.timingMs = null;
    busyOverRun.timingMsRaw = null;
    delete busyOverRun.subMetricsRaw;
    delete busyOverRun.writerSegments;
    busyOverRun.txQueryStats['driver.consumed'].queryCalls += 5;

    const vBusyFail = lib.evaluateStage3gVerdict(busyOverWork);
    expect(vBusyFail.passed).toBe(false);
    expect(vBusyFail.failures.join('\n')).toMatch(/growth-5::wake#driver\.consumed queryCalls=/);
  });
});
