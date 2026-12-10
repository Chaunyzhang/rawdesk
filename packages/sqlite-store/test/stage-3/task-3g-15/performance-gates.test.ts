import { expect, it } from 'vitest';

const lib = await import(new URL('../../../../../scripts/performance/3g/lib.mjs', import.meta.url).href);
const timing = { n: 20, p50: 5, p95: 8 };
const memory = { maxRssMBRaw: 120, peakHeapUsedMBRaw: 30 };

const cleanStats = {
  queryCalls: 18,
  rowsReturned: 6,
  rowsModified: 9,
  fullScanTables: [] as string[],
  fullIndexScanTables: [] as string[],
  fullIndexScanQueryCount: 0,
  hasFullIndexScan: false,
  estimatedFullScanRowsVisited: 0,
  queries: [{
    sqlPreview: 'SELECT 1 FROM current_rows WHERE domain=? AND id=?',
    calls: 18,
    rowsReturned: 6,
    rowsModified: 9,
    totalTimeMs: 0.2,
    hasFullTableScan: false,
    fullTableScans: [],
    hasFullIndexScan: false,
    fullIndexScans: [],
    planDetails: ['SEARCH current_rows USING PRIMARY KEY'],
  }],
};

// The contract's single-letter deletion limits (P50 16 ms / P95 40 ms reference lines, RSS 192 MB / heap 80 MB caps)
// judge the deletion transaction itself: missing transaction telemetry fails, RSS/heap cap breaches fail, and ms breaches record warnings only.
it('fails a deletion run without its transaction sample or writer segment, or over memory limits while recording ms breaches as warnings', () => {
  const evaluate = (change: (run: any) => void = () => {}) => {
    const sample = { n: 20, p50: 3, p95: 4 };
    const run: any = { tier: '1k-5', op: 'envelope_delete', counts: { msgCount: 1000, roleCount: 5 },
      timingMsRaw: { ...timing }, memory: { ...memory }, subMetricsRaw: { tx_envelope_delete: sample },
      writerSegments: { 'envelope.delete': { sqlMsRaw: { n: 20, p50: 0.3, p95: 0.4 }, totalMsRaw: sample } },
      queryStats: { ...cleanStats },
      txQueryStats: { 'envelope.delete': { ...cleanStats } } };
    change(run);
    return lib.evaluateStage3gVerdict({ runs: [run] }, { allowMissingExplain: true });
  };
  const failures = (change?: (run: any) => void) =>
    (evaluate(change).failures as string[]).filter(failure => failure.startsWith('1k-5::envelope_delete'));

  expect(failures()).toEqual([]);
  expect(failures(run => { run.timingMsRaw.p95 = 40; run.memory.maxRssMBRaw = 192; run.memory.peakHeapUsedMBRaw = 80; })).toEqual([]);
  expect(failures(run => { delete run.subMetricsRaw.tx_envelope_delete; delete run.writerSegments['envelope.delete']; })).toEqual([
    '1k-5::envelope_delete missing required subMetric tx_envelope_delete',
    '1k-5::envelope_delete missing required writerSegments for envelope.delete',
  ]);
  const overVerdict = evaluate(run => { run.timingMsRaw.p95 = 40.5; run.memory.maxRssMBRaw = 193; });
  expect((overVerdict.failures as string[]).filter(failure => failure.startsWith('1k-5::envelope_delete'))).toEqual([
    '1k-5::envelope_delete maxRssMB=193 exceeded contract limit 192 (L=192)',
  ]);
  expect((overVerdict.warnings as string[]).join('\n')).toMatch(/1k-5::envelope_delete p95=40\.5 exceeded reference line 40.*\[record-only\]/);
});

// The full matrix also needs the offline backlog cell: every operation on the 50-role world with one stopped role,
// plus that role's recovery, which only passes when the worker's own gate checks passed.
it('fails a full matrix without the offline backlog cell or with a recovery whose gate did not pass', () => {
  const failures = (runs: object[]) => (lib.evaluateStage3gVerdict({ runs }, { allowMissingExplain: true, requireOfflineCell: true })
    .failures as string[]).filter(failure => failure.startsWith('Missing offline backlog cell') || failure.endsWith('offline backlog gate not passed'));
  const recovery = (resultSummary: object) => ({ tier: '1k-50-offline', op: 'offline_recovery', counts: { msgCount: 1000, roleCount: 50 },
    timingMsRaw: { ...timing }, memory: { ...memory }, resultSummary, queryStats: { ...cleanStats },
    txQueryStats: {
      'execution.prepare': { ...cleanStats },
      'session.issue': { ...cleanStats },
      'driver.consumed': { ...cleanStats },
      'driver.terminal': { ...cleanStats },
      'envelope.delete': { ...cleanStats },
    } });

  const missing = failures([]);
  for (const op of ['offline_recovery', 'wake', 'envelope_delete', 'read_owner_ceo', 'catchup_gap50_whole']) {
    expect(missing).toContain('Missing offline backlog cell 1k-50-offline::' + op);
  }
  expect(failures([recovery({ backlog: 96 })])).toContain('1k-50-offline::offline_recovery offline backlog gate not passed');
  const passed = failures([recovery({ gate: 'passed', backlog: 96 })]);
  expect(passed).not.toContain('1k-50-offline::offline_recovery offline backlog gate not passed');
  expect(passed).not.toContain('Missing offline backlog cell 1k-50-offline::offline_recovery');
  expect(passed).toContain('Missing offline backlog cell 1k-50-offline::wake');
});
