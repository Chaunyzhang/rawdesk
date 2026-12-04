import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { beforeAll, expect, it } from 'vitest';
import type { TreeControlReceipt, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { commitControlReceipt, type PressureBoundary } from '../../../src/control.js';
import { caughtUp, checkStopped } from '../pressure-matrix.js';

const coldBuildMs = 300_000;
const proof = 'interrupt_while_pipe_is_waiting_and_replay_from_original_position';
let stdout: string;

// Run the proof once for both assertions, from a target with no compiled artifacts.
beforeAll(async () => {
  const target = await mkdtemp(join(tmpdir(), 'pressure-cargo-'));
  try {
    ({ stdout } = await promisify(execFile)('cargo', ['test', '--locked', '--manifest-path', 'apps/tree-proxy/Cargo.toml',
      '--target-dir', target, '--lib', '--message-format=json', proof, '--', '--nocapture'], {
      cwd: new URL('../../../../../', import.meta.url), timeout: coldBuildMs,
    }));
  } finally { await rm(target, { recursive: true, force: true }); }
}, coldBuildMs + 30_000);

it('compiles the tree-proxy test executable from an empty Cargo target', () => {
  const artifacts = stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  expect(artifacts).toContainEqual(expect.objectContaining({
    reason: 'compiler-artifact', target: expect.objectContaining({ name: 'rawdesk_tree_proxy' }),
    executable: expect.any(String), fresh: false,
  }));
});

it('correlates a control received during the native pipe wait with replay and a durable company commit', async () => {
  const line = stdout.split('\n').find(s => s.startsWith('task-35 '));
  expect(line).toBeDefined();
  const evidence: { identity: TreeIdentityReport; receipt: TreeControlReceipt; before: PressureBoundary; after: PressureBoundary } =
    JSON.parse(line!.slice('task-35 '.length));
  const { identity, receipt } = evidence;
  const before = { identity, boundary: evidence.before };
  expect(receipt.round).toEqual(identity.activeRound);
  expect(receipt.tree).toEqual(identity.tree);
  expect(receipt.outcome).toBe('osAcknowledged');
  expect(checkStopped(before, { identity }, 19)).toBe(true);
  expect(checkStopped({ ...before, boundary: { ...before.boundary, pipeWait: { ...before.boundary.pipeWait, waits: 0 } } },
    { identity }, 19)).toBe(false);
  expect(caughtUp(before, { identity, boundary: evidence.after })).toBe(true);
  expect(caughtUp(before, { identity, boundary: { ...evidence.after, positions: evidence.before.positions } })).toBe(false);

  const directory = await mkdtemp(join(tmpdir(), 'control-commit-'));
  const company = receipt.round.role;
  const database = { company, path: join(directory, 'company.sqlite') };
  const id = receipt.header.requestId;
  const marks: number[] = [];
  try {
    const db = openCompanyDatabase(database);
    try {
      const writer = companyTransactions(db, company);
      await commitControlReceipt(receipt, async original => {
        writer.commit({ method: 'occupancy.interrupt', target: company, params: { round: receipt.round },
          protocolMajor: 1, commandId: id }, { source: company, sourceGeneration: 1, subjectId: 'owner', principal: 'owner' }, tx => {
          tx.apply({ rows: [{ ref: { domain: 'pressure.receipt', id }, next: { version: 1, value: original } }] });
          return { commandId: id, status: 'applied', result: {}, commitSequence: tx.commitSequence };
        });
      }, (request, attempt, stage, at) => {
        expect([request, attempt]).toEqual([id, receipt.round.attemptId]);
        expect(stage).toBe(marks.length ? 'committedMs' : 'commitQueuedMs');
        marks.push(at);
      });
    } finally { db.close(); }
    const reopened = openCompanyDatabase(database);
    try {
      const stored = reopened.prepare("SELECT value_json FROM current_rows WHERE domain='pressure.receipt' AND id=?").get(id);
      expect(JSON.parse(String(stored?.value_json))).toEqual(receipt);
    } finally { reopened.close(); }
    expect(marks).toHaveLength(2);
    expect(marks[1]).toBeGreaterThan(marks[0]!);
    expect(controlClockMs()).toBeGreaterThanOrEqual(marks[1]!);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
