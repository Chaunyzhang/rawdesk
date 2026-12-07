import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { socketDirectory } from '@rawdesk/device-transport/local';
import { afterAll, expect, it, vi } from 'vitest';
import { sampleDeliveryTiming } from '../../stage-2/task-wire/mailbox-proof.js';
import { measureFirstPage, measureDeliveries } from './performance.js';

// The shared F10 fixture imports fork during module setup. Add the read-only
// probe to that engine's existing preload list before the fixture is imported.
const restoreFork = await vi.hoisted(async () => {
  const { default: cp } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const { fileURLToPath } = await import('node:url');
  const probe = fileURLToPath(new URL('./performance-receive.cjs', import.meta.url));
  const fork = cp.fork;
  const spy = vi.spyOn(cp, 'fork').mockImplementation((module, args, options) => {
    const preloads = options?.execArgv ?? [];
    if (!preloads.some(arg => /[/\\]slice-i14[/\\]profile\.cjs$/.test(arg))) return fork(module, args, options);
    return fork(module, args, { ...options, execArgv: [...preloads, '--require', probe] });
  });
  syncBuiltinESMExports();
  return () => { spy.mockRestore(); syncBuiltinESMExports(); };
});
afterAll(restoreFork);

const request = process.env.RAWDESK_PERFORMANCE_BATCH;
const runs: { artifact?: string; hotCount: number; output?: string }[] = request
  ? [JSON.parse(request)] : Array.from({ length: 3 }, () => ({ hotCount: 20 }));

const checkout = fileURLToPath(new URL('../../../../../', import.meta.url));
const gate = await import(new URL('../../../../../scripts/test-3f-performance.mjs', import.meta.url).href);
const batches: ReturnType<typeof gate.summarizeBatch>[] = [];

// Each batch owns a new world and a single explicitly warmed resident tree.
it.each(runs)('measures first page and idle deliveries in batch %#', async ({ artifact, hotCount, output }) => {
  let paths: string[] = [];
  const { page, deliveries } = await sampleDeliveryTiming({
    async firstPage(...args) {
      const page = await measureFirstPage(...args);
      paths = [args[2], socketDirectory({ instanceRoot: args[2], instanceId: page.world.instanceId })];
      const mark = JSON.parse(readFileSync(join(args[2], 'create-received.json'), 'utf8'));
      expect(mark.receivedMs).toBeGreaterThanOrEqual(page.startedMs);
      expect(mark.receivedMs).toBeLessThanOrEqual(page.receiptMs);
      return { ...page, engineToReceiptMs: page.receiptMs - mark.receivedMs,
        clientToEngineMs: mark.receivedMs - page.startedMs, commandId: String(mark.commandId), receivedMs: Number(mark.receivedMs) };
    },
    async deliveries(client, world, workspace, db, root) {
      const rows = db.prepare("SELECT receipt_json FROM command_receipts WHERE request_json->>'$.method'='organization.create'").all();
      expect(rows).toHaveLength(1);
      const creation = JSON.parse(String(rows[0]!.receipt_json));
      expect(creation).toMatchObject({ status: 'applied', result: { world } });
      return { creation, ...await measureDeliveries(client, world, workspace, db, root, hotCount) };
    },
  }, artifact);
  expect(page.commandId).toBe(deliveries.creation.commandId);
  for (const path of paths) expect(existsSync(path), path).toBe(false);
  for (const pid of [deliveries.processes.vendor, deliveries.processes.proxy, deliveries.processes.vendorParent, ...deliveries.processes.hosts])
    expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
  const raw = { page, ...deliveries };
  if (output) writeFileSync(output, JSON.stringify(raw), { flag: 'wx' });
  else batches.push(gate.summarizeBatch(raw, hotCount));
}, 30_000);

afterAll(async () => {
  if (request || batches.length !== runs.length) return;
  const report = { mode: 'slice', ...gate.host, ...await gate.identify(checkout), batches,
    summary: gate.summarizeRun(batches) };
  const decision = gate.verdict('slice', report.summary, undefined, gate.calibration());
  console.info('U03/U14 slice', JSON.stringify({ ...report, ...decision }));
  expect(decision.code, decision.reason).toBe(0);
});
