import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { appendAudit, closeAuditForTest } from '@rawdesk/diagnostics/audit';
import { collectChildExit } from '@rawdesk/diagnostics/crash';
import { createDiagnostics } from '@rawdesk/diagnostics/log';
import { startMetrics } from '@rawdesk/diagnostics/metrics';
import { runDiagnosticsCli } from '../../src/diagnostics.js';

const now = Date.parse('2026-12-11T08:00:00Z');
let root: string;

// One instance with a little of every record, written the way the processes write it.
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'rd-cli-diag-'));
  let clock = now - 120_000;
  const engine = createDiagnostics({ root, component: 'engine', build: 'b', launchId: 'e', now: () => clock });
  const segment = engine.span('engine.command', { commandId: 'create-1' });
  clock += 7_000;
  segment.end('applied');
  engine.op({ method: 'worlds.create', commandId: 'create-1', kind: 'command', result: 'applied', durationMs: 7_000 });
  engine.op({ method: 'agents.loginStatus', commandId: 'read-1', kind: 'query', result: 'read', durationMs: 4_200 });
  engine.fault(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), { commandId: 'read-2', segment: 'engine.query' });
  engine.span('driver-host.open', { commandId: 'send-9' });
  engine.mark('received', { commandId: 'send-9', attemptId: 'attempt-9' });
  for (const toolName of ['templates.list', 'templates.addRole']) {
    engine.op({ method: 'tools.call', toolName, commandId: 'call-' + toolName, attemptId: 'attempt-9',
      kind: 'command', result: 'applied', durationMs: 10 });
  }
  const series = startMetrics(engine, { now: () => clock, intervalMs: 3_600_000 });
  await series.sample();
  await series.stop();
  await engine.flush();
  appendAudit(root, { auditId: 'audit-1', atMs: now - 30_000, kind: 'signedBuild', actorKind: 'updater', targetRef: 'build-7',
    operation: 'build.verify', result: 'verified' });
  collectChildExit(root, { component: 'engine', pid: 4242, build: 'b', exitCode: null, signal: 'SIGKILL', collectedBy: 'supervisor', now: now - 10_000 });
});
afterAll(() => { closeAuditForTest(); rmSync(root, { recursive: true, force: true }); });

async function run(...args: string[]) {
  let out = '';
  const code = await runDiagnosticsCli(['diagnostics', ...args, '--instance', 'dev-1'], { root, now, write: text => { out += text; } });
  return { code, lines: out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}

it('lists log lines filtered by component, method and error code', async () => {
  expect((await run('logs', '--code', 'ECONNREFUSED')).lines).toEqual([expect.objectContaining({ kind: 'fault', category: 'network', commandId: 'read-2' })]);
  expect((await run('logs', '--method', 'worlds.create', '--component', 'engine')).lines.map(line => line.commandId)).toEqual(['create-1']);
});

it('lists the slowest operations first', async () => {
  expect((await run('slow', '--limit', '2')).lines.map(line => line.method)).toEqual(['worlds.create', 'agents.loginStatus']);
});

it('lists segments that started and never ended', async () => {
  expect((await run('lost')).lines).toEqual([expect.objectContaining({ component: 'engine', segment: 'driver-host.open', commandId: 'send-9' })]);
});

it('filters slow operations by tool name before applying the limit', async () => {
  const { lines } = await run('slow', '--tool', 'templates.addRole', '--limit', '1');
  expect(lines.map(line => line.toolName)).toEqual(['templates.addRole']);
});

it('filters trace operations by tool name across the linked attempt', async () => {
  const [trace] = (await run('trace', 'send-9', '--tool', 'templates.list')).lines;
  expect(trace.lines.map((line: { toolName: string }) => line.toolName)).toEqual(['templates.list']);
});

it('shows every segment of one command', async () => {
  const [trace] = (await run('trace', 'create-1')).lines;
  expect(trace.segments).toEqual([expect.objectContaining({ segment: 'engine.command', durationMs: 7_000, result: 'applied' })]);
  expect(trace.lines.map((line: { method: string }) => line.method)).toEqual(['worlds.create']);
});

it('shows current readings and per-method latency', async () => {
  const [view] = (await run('metrics')).lines;
  expect(view.current[0].readings).toHaveProperty('rssBytes');
  expect(view.methods[0]).toMatchObject({ method: 'worlds.create', maxMs: 7_000 });
});

it('reads the audit index', async () => {
  expect((await run('audit', '--target', 'build-7')).lines).toEqual([expect.objectContaining({ kind: 'signedBuild', operation: 'build.verify', result: 'verified' })]);
});

it('lists crash summaries', async () => {
  expect((await run('crashes')).lines).toEqual([expect.objectContaining({ component: 'engine', pid: 4242, signal: 'SIGKILL' })]);
});

it('previews the diagnostic bundle and writes it only when confirmed', async () => {
  const out = join(root, 'bundle.jsonl.gz');
  const preview = await run('export', '--out', out);
  expect(preview.lines[0].preview.files.map((file: { name: string }) => file.name)).toContain('ops/engine/2026-12-11.jsonl');
  expect(existsSync(out)).toBe(false);
  const confirmed = await run('export', '--out', out, '--yes');
  expect(confirmed.lines[1].exported.file).toBe(out);
  expect(existsSync(out)).toBe(true);
});
