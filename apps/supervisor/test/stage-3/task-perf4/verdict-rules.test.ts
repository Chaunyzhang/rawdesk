import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const PERF_3G_DIR = join(REPO_ROOT, 'scripts/performance/3g');

async function importLib() {
  return import(/* @vite-ignore */ pathToFileURL(join(PERF_3G_DIR, 'lib.mjs')).href);
}

describe('work-amount verdict criteria, scan whitelist, and invariance checks', () => {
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
    const parts = tier.split('-');
    const rolesCount = Number(parts[1]);
    const baseLat = 1.0;

    let summary: Record<string, any> = {};
    let returned = 20;
    const calls = 20;
    if (op === 'read_owner_ceo' || op === 'read_group0' || op === 'read_whole_mailbox' || op === 'catchup_cold_subscribe') {
      summary = { entries: 100, deliveries: 0 };
      returned = 100;
    } else if (op === 'catchup_gap50_scoped' || op === 'catchup_gap50_whole') {
      summary = { entries: 50, deliveries: 10, pages: 1 };
      returned = 60;
    } else if (op === 'activity_ceo' || op === 'activity_world' || op === 'catchup_cold_activity') {
      summary = { roleSnapshots: op === 'activity_world' ? rolesCount : 1, events: 100 };
      returned = 100;
    } else if (op === 'inbox_list') {
      summary = { items: 100, complete: false };
      returned = 100;
    } else if (op === 'system_messages') {
      summary = { messages: 4, complete: true };
      returned = 4;
    } else if (op === 'offline_recovery') {
      summary = { gate: 'passed', backlog: 96 };
      returned = 40;
    }

    const run: Record<string, any> = {
      tier,
      op,
      counts: { msgCount: 1000, roleCount: rolesCount },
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
    } else if (op === 'envelope_delete' || op === 'envelope_delete_multi') {
      if (op === 'envelope_delete') {
        run.subMetricsRaw = { tx_envelope_delete: { n: 20, p50: 3, p95: 4 } };
        run.writerSegments = { 'envelope.delete': seg };
      }
      run.txQueryStats = { 'envelope.delete': makeStats({ calls: 18, returned: 6, modified: 9 }) };
      run.queryStats = run.txQueryStats['envelope.delete'];
    } else if (op === 'offline_recovery') {
      run.txQueryStats = {
        'execution.prepare': makeStats({ calls: 40, returned: 15, modified: 12 }),
        'session.issue': makeStats({ calls: 6, returned: 1, modified: 3 }),
        'driver.consumed': makeStats({ calls: 35, returned: 14, modified: 18 }),
        'driver.terminal': makeStats({ calls: 32, returned: 13, modified: 14 }),
        'envelope.delete': makeStats({ calls: 24, returned: 9, modified: 15 }),
      };
      run.queryStats = makeStats({ calls: 137, returned: 52, modified: 62 });
    }
    return run;
  }

  function buildFullReport(lib: any, { includeOffline = false }: { includeOffline?: boolean } = {}) {
    const runs: Array<Record<string, any>> = [];
    const explainTiers: string[] = [...(lib.STANDARD_TIERS as string[])];
    for (const tier of lib.STANDARD_TIERS as string[]) {
      for (const op of Object.keys(lib.CONTRACT_THRESHOLDS.ops)) {
        runs.push(makeSyntheticRun(tier, op));
      }
    }
    if (includeOffline) {
      explainTiers.push(lib.OFFLINE_CELL.tier);
      for (const op of [...Object.keys(lib.CONTRACT_THRESHOLDS.ops), lib.OFFLINE_CELL.op]) {
        runs.push(makeSyntheticRun(lib.OFFLINE_CELL.tier, op));
      }
    }
    return {
      identity: { verifiedBefore: true, verifiedAfter: true, beforeDigest: 'aa', afterDigest: 'aa', expectedRevision: 'a'.repeat(40), revisionMatch: true },
      equivalence: { allExact: true, mismatchCount: 0 },
      explain: {
        tiers: explainTiers.map(tier => ({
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
    const report = buildFullReport(lib, { includeOffline: true });
    findRun(report, '1k-5', 'system_messages').timingMsRaw.p50 = 18.4;
    findRun(report, '1k-5', 'read_owner_ceo').timingMsRaw.p95 = 350;
    findRun(report, '1k-50', 'wake').timingMsRaw.p50 = 120;
    findRun(report, '1k-50', 'wake').writerSegments['execution.prepare'].sqlMsRaw.p95 = 95;
    findRun(report, '1k-500', 'subscribe_push_relevant').timingMsRaw.p95 = 25;

    const verdict = lib.evaluateStage3gVerdict(report, { requireAllStandardTiers: true, requireOfflineCell: true });
    expect(verdict.passed).toBe(true);
    expect(verdict.failureCount).toBe(0);
    expect(verdict.warningCount).toBeGreaterThan(0);
    expect(verdict.timingMarkerCount).toBeGreaterThan(0);
    expect(verdict.warnings.join('\n')).toMatch(/record-only/);
  });

  it('enforces constant statement count across 1k-5, 1k-50, and 1k-500 for ALL ops and 6 write tx types', async () => {
    const lib = await importLib();

    const badReadCalls = buildFullReport(lib);
    findRun(badReadCalls, '1k-50', 'read_owner_ceo').queryStats.queryCalls += 1;
    const vRead = lib.evaluateStage3gVerdict(badReadCalls);
    expect(vRead.passed).toBe(false);
    expect(vRead.failures.join('\n')).toMatch(/role-invariance::read_owner_ceo queryCalls varied/);

    // Record-only ops (envelope_delete_multi, catchup_cold_inbox) MUST also be checked across 1k-5 / 1k-50 / 1k-500
    for (const recOp of ['envelope_delete_multi', 'catchup_cold_inbox'] as const) {
      const badRec = buildFullReport(lib);
      findRun(badRec, '1k-500', recOp).queryStats.queryCalls += 3;
      const vRec = lib.evaluateStage3gVerdict(badRec);
      expect(vRec.passed, recOp).toBe(false);
      expect(vRec.failures.join('\n')).toContain(`role-invariance::${recOp} queryCalls varied`);
    }

    // All 6 write tx types MUST keep identical queryCalls across 1k-5, 1k-50, and 1k-500
    for (const [hostOp, txOp] of [
      ['wake', 'conversation.send'],
      ['wake', 'execution.prepare'],
      ['wake', 'session.issue'],
      ['wake', 'driver.consumed'],
      ['wake', 'driver.terminal'],
      ['envelope_delete', 'envelope.delete'],
    ] as const) {
      const badTx = buildFullReport(lib);
      findRun(badTx, '1k-500', hostOp).txQueryStats[txOp].queryCalls += 1;
      const vt = lib.evaluateStage3gVerdict(badTx);
      expect(vt.passed, txOp).toBe(false);
      expect(vt.failures.join('\n')).toContain(`role-invariance::${hostOp}#${txOp} queryCalls varied`);
    }

    // Standalone offline cell (1k-50-offline) does NOT trigger cross-tier invariance failures,
    // while offline_recovery must still obey query-plan scan rules (checked in scan test below).
    const offlineOnlyDiff = buildFullReport(lib, { includeOffline: true });
    findRun(offlineOnlyDiff, '1k-50-offline', 'offline_recovery').queryStats.queryCalls += 7;
    findRun(offlineOnlyDiff, '1k-50-offline', 'read_owner_ceo').queryStats.queryCalls += 7;
    expect(lib.evaluateStage3gVerdict(offlineOnlyDiff).passed).toBe(true);
  });

  it('allows whitelisted queue/singleton tables (including mail_completion_reviews) and fails on history-growing scans', async () => {
    const lib = await importLib();

    const whitelisted = buildFullReport(lib);
    findRun(whitelisted, '1k-5', 'wake').txQueryStats['execution.prepare'] = makeStats({
      calls: 30,
      returned: 12,
      modified: 8,
      fullTableScans: [{ table: 'world_state', detail: 'SCAN world_state' }],
      fullIndexScans: [
        { table: 'memory_pending_sources', detail: 'SCAN memory_pending_sources USING COVERING INDEX memory_pending_sources_record' },
        { table: 'memory_pending_blind_replies', detail: 'SCAN memory_pending_blind_replies USING COVERING INDEX memory_pending_blind_idx' },
      ],
      sql: 'SELECT commit_sequence FROM world_state',
    });
    findRun(whitelisted, '1k-5', 'envelope_delete').txQueryStats['envelope.delete'] = makeStats({
      calls: 18,
      returned: 6,
      modified: 9,
      fullTableScans: [{ table: 'mail_completion_reviews', detail: 'SCAN mail_completion_reviews' }],
      sql: 'SELECT message_id FROM mail_completion_reviews LIMIT 100',
    });
    findRun(whitelisted, '1k-5', 'read_owner_ceo').queryStats = makeStats({
      calls: 20,
      returned: 100,
      modified: 0,
      fullIndexScans: [{ table: 'memory_blind_originals', detail: 'SCAN memory_blind_originals USING COVERING INDEX sqlite_autoindex_memory_blind_originals_1' }],
      sql: 'SELECT 1 FROM memory_blind_originals LIMIT 1',
    });
    expect(lib.evaluateStage3gVerdict(whitelisted).passed).toBe(true);

    // Genuine history-growing table scan -> FAIL
    const historyScan = buildFullReport(lib);
    findRun(historyScan, '1k-5', 'activity_world').queryStats = makeStats({
      calls: 20,
      returned: 100,
      modified: 0,
      fullTableScans: [{ table: 'activity_events', detail: 'SCAN activity_events' }],
      sql: 'SELECT event_id FROM activity_events ORDER BY commit_sequence LIMIT 100',
    });
    const vh = lib.evaluateStage3gVerdict(historyScan);
    expect(vh.passed).toBe(false);
    expect(vh.failures.join('\n')).toMatch(/activity_events/);

    // Offline recovery scanning a history-growing table -> FAIL
    const offlineHistoryScan = buildFullReport(lib, { includeOffline: true });
    findRun(offlineHistoryScan, '1k-50-offline', 'offline_recovery').txQueryStats['execution.prepare'] = makeStats({
      calls: 40,
      returned: 15,
      modified: 12,
      fullTableScans: [{ table: 'activity_events', detail: 'SCAN activity_events' }],
      sql: 'SELECT event_id FROM activity_events',
    });
    const vOffScan = lib.evaluateStage3gVerdict(offlineHistoryScan);
    expect(vOffScan.passed).toBe(false);
    expect(vOffScan.failures.join('\n')).toMatch(/1k-50-offline::offline_recovery#execution\.prepare.*activity_events/);

    // Growing index scan -> FAIL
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

  it('enforces hardcoded paged bounds with actual gap50 pages, requires ref queryStats strictly, and rejects missing telemetry even with allowMissingExplain', async () => {
    const lib = await importLib();

    // Literal expected metadata counts: chatPage=40 (100+40=140), inboxPage=11 (100+11=111), chatSubscribeBatch=12
    const exactBound = buildFullReport(lib);
    findRun(exactBound, '1k-5', 'read_owner_ceo').queryStats.rowsReturned = 140;
    findRun(exactBound, '1k-5', 'inbox_list').queryStats.rowsReturned = 111;
    const gapExact = findRun(exactBound, '1k-5', 'catchup_gap50_scoped');
    gapExact.resultSummary = { entries: 50, deliveries: 10, pages: 2 };
    gapExact.queryStats.rowsReturned = 60 + 2 * 12; // 84
    expect(lib.evaluateStage3gVerdict(exactBound).passed).toBe(true);

    const overInbox = buildFullReport(lib);
    findRun(overInbox, '1k-5', 'inbox_list').queryStats.rowsReturned = 112; // > 100 + 11 = 111
    const vp = lib.evaluateStage3gVerdict(overInbox);
    expect(vp.passed).toBe(false);
    expect(vp.failures.join('\n')).toMatch(/1k-5::inbox_list paged rowsReturned=112 exceeded output\(100\)\+metadata\(11\)=111/);

    const overGapPages = buildFullReport(lib);
    const gapOver = findRun(overGapPages, '1k-5', 'catchup_gap50_scoped');
    gapOver.resultSummary = { entries: 50, deliveries: 10, pages: 2 };
    gapOver.queryStats.rowsReturned = 85; // > 60 + 2 * 12 = 84
    expect(lib.evaluateStage3gVerdict(overGapPages).failures.join('\n')).toMatch(/catchup_gap50_scoped paged rowsReturned=85 exceeded output\(60\)\+metadata\(24\)=84/);

    const missingGapPages = buildFullReport(lib);
    delete findRun(missingGapPages, '1k-5', 'catchup_gap50_whole').resultSummary.pages;
    expect(lib.evaluateStage3gVerdict(missingGapPages).failures.join('\n')).toMatch(/missing required resultSummary\.pages/);

    // Reference comparison: higher work fails; reference missing queryStats ALWAYS fails (even if whole ref lacks queryStats)
    const ref = buildFullReport(lib);
    const cand = buildFullReport(lib);
    findRun(cand, '1k-5', 'system_messages').queryStats.queryCalls = 21;
    findRun(ref, '1k-5', 'system_messages').queryStats.queryCalls = 20;
    const vRef = lib.evaluateStage3gVerdict(cand, { referenceReport: ref });
    expect(vRef.passed).toBe(false);
    expect(vRef.failures.join('\n')).toMatch(/1k-5::system_messages queryCalls=21 exceeded reference 20/);

    const refWithoutStats = buildFullReport(lib);
    for (const r of refWithoutStats.runs) delete r.queryStats;
    const vRefWithoutStats = lib.evaluateStage3gVerdict(cand, { referenceReport: refWithoutStats });
    expect(vRefWithoutStats.passed).toBe(false);
    expect(vRefWithoutStats.failures.join('\n')).toMatch(/missing queryStats evidence in --reference report/);

    // Memory table limit still fails
    const badMem = buildFullReport(lib);
    findRun(badMem, '1k-5', 'read_group0').memory.maxRssMBRaw = 321;
    expect(lib.evaluateStage3gVerdict(badMem).failures.join('\n')).toMatch(/1k-5::read_group0 maxRssMB=321 exceeded contract limit 320/);

    // allowMissingExplain MUST NOT bypass missing queryStats
    const missingQs = buildFullReport(lib);
    delete findRun(missingQs, '1k-5', 'wake').queryStats;
    const vNoQs = lib.evaluateStage3gVerdict(missingQs, { allowMissingExplain: true });
    expect(vNoQs.passed).toBe(false);
    expect(vNoQs.failures.join('\n')).toMatch(/1k-5::wake missing required queryStats work telemetry/);
  });

  it('skips ms checks on machineBusy cells while still enforcing statement invariance and query plans', async () => {
    const lib = await importLib();
    const busyOk = buildFullReport(lib);
    const busyRun = findRun(busyOk, '1k-50', 'wake');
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

    // Same machineBusy cell MUST still fail if write-tx statement count diverges from 1k-5 / 1k-500
    const busyDiverge = buildFullReport(lib);
    const busyOverRun = findRun(busyDiverge, '1k-50', 'wake');
    busyOverRun.machineBusy = true;
    busyOverRun.timingMs = null;
    busyOverRun.timingMsRaw = null;
    delete busyOverRun.subMetricsRaw;
    delete busyOverRun.writerSegments;
    busyOverRun.txQueryStats['driver.consumed'].queryCalls += 5;

    const vBusyFail = lib.evaluateStage3gVerdict(busyDiverge);
    expect(vBusyFail.passed).toBe(false);
    expect(vBusyFail.failures.join('\n')).toMatch(/role-invariance::wake#driver\.consumed queryCalls varied/);
  });
});
