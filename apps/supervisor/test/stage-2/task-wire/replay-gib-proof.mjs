import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { caughtUp, checkStopped, untilSample, supervisePressureGroup } from '../../../target/test/stage-2/pressure-matrix.js';
import { openPressureGroup } from './pressure-assembly.mjs';

// Read the two real pipe tails back from the registered zstd artifacts. A
// temporarily empty spool alone cannot prove that both kernel pipes are empty.
function archivedTails(group, hot, stopped, through, tail) {
  const db = new DatabaseSync(group.baseline.database.path, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT value_json->>'$.file' AS file, value_json->>'$.last' AS last FROM current_rows
      WHERE domain='artifacts.rawSegment' AND value_json->>'$.tree.launchId'=? AND value_json->>'$.stream'='rawOutput'
      AND value_json->>'$.last'>? ORDER BY last`).all(hot.identity.tree.launchId, stopped);
    if (rows.at(-1)?.last !== through) return false;
    const seen = [false, false], previous = [Buffer.alloc(0), Buffer.alloc(0)];
    for (const row of rows) {
      const raw = zstdDecompressSync(readFileSync(join(group.endpoint.instanceRoot, 'archive', row.file)));
      for (let offset = 0; offset < raw.length;) {
        const end = offset + 17 + raw.readUInt32LE(offset + 8), pipe = raw[offset + 12] & 1;
        const bytes = Buffer.concat([previous[pipe], raw.subarray(offset + 17, end)]);
        seen[pipe] ||= bytes.includes(tail);
        previous[pipe] = bytes.subarray(Math.max(0, bytes.length - tail.length + 1));
        offset = end;
      }
    }
    return seen.every(Boolean);
  } finally { db.close(); }
}

const quota = 2 ** 30;
const timeout = 240000;
if (process.argv.includes('--single-worker')) {
  const report = r => {
    console.log(JSON.stringify(r));
    process.send?.({ wait: r.wait ?? r.phase, ...(r.progress && { value: JSON.stringify(r.progress) }) });
  };
  const group = await openPressureGroup({ trees: 1, hotPercent: 100 }, { progress: wait => report({ wait }) });
  const [hot] = group.trees;
  const tree = hot.identity.tree.launchId;
  const cancel = new AbortController();
  const sample = () => group.sample(hot, cancel.signal);
  try {
    // Withhold the client's FIN after writing an authentic ACK. A completed
    // request must allow the next durable range to advance.
    writeFileSync(join(group.endpoint.instanceRoot, 'delay-ack-fin'), '');
    await group.holdConsumers();
    const start = join(hot.workspace, 'start-pressure');
    writeFileSync(start + '.tmp', String(quota), { flag: 'wx' });
    renameSync(start + '.tmp', start);
    const stopped = await untilSample(sample, s => checkStopped(s, hot, quota),
      s => ({ bytes: s.identity.unconfirmedBytes }), 'pipe wait ' + tree, timeout, cancel.signal, report);
    const last = stopped.boundary.segments.at(-1).last;
    assert.ok(stopped.identity.unconfirmedBytes >= quota - 17 && stopped.identity.unconfirmedBytes <= quota);
    report({ phase: 'stopped', tree, quota: stopped.boundary.quotaBytes, bytes: stopped.identity.unconfirmedBytes,
      last, pipeWait: stopped.boundary.pipeWait });
    await group.resumeConsumers();
    const finished = await untilSample(sample, s => {
      const positions = s.boundary.positions.filter(p => p.stream === 'rawOutput');
      const through = positions[0].contiguousThrough;
      return caughtUp(stopped, s) && existsSync(join(hot.workspace, 'pressure-ended')) &&
        s.identity.unconfirmedBytes === 0 && positions.length === 3 && positions.every(p => p.contiguousThrough === through) &&
        archivedTails(group, hot, last, through, readFileSync(join(hot.workspace, 'pressure-ended')));
    }, s => {
      const positions = s.boundary.positions.filter(p => p.stream === 'rawOutput');
      const goal = Math.max(last + 1, ...positions.map(p => p.contiguousThrough));
      const pending = positions.filter(p => p.contiguousThrough < goal || p.gaps.length);
      return pending.length ? Object.fromEntries(pending.map(p => [p.consumer, p.contiguousThrough])) : { tail: goal };
    }, 'replay ' + tree, timeout, cancel.signal, report);
    report({ phase: 'fully archived', tree, quota: finished.boundary.quotaBytes, last,
      positions: finished.boundary.positions, bytes: finished.identity.unconfirmedBytes, pipeWait: finished.boundary.pipeWait });
  } finally {
    cancel.abort();
    await group.close();
  }
} else {
  await supervisePressureGroup('', { trees: 1, hotPercent: 100 }, timeout, fileURLToPath(import.meta.url));
}
