import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { app, crashReporter, type WebContents } from 'electron';
import { collectChildExit, installCrashCapture } from '@rawdesk/diagnostics/crash';
import { faultCategories, type FaultCategory } from '@rawdesk/diagnostics/fields';
import { createDiagnostics, installDiagnostics, type Diagnostics, type Span } from '@rawdesk/diagnostics/log';
import { startMetrics } from '@rawdesk/diagnostics/metrics';

// The desktop writes the same local records as the engine and the supervisor, under
// the same instance root: logs/ops/desktop, logs/trace/desktop, logs/crash/desktop.
// It is started with its output ignored, so nothing it says on stdout or stderr is kept.
let current: Diagnostics | undefined;
let currentBuild = 'unknown';

export function startDesktopDiagnostics(instanceRoot: string, build: string) {
  const diagnostics = installDiagnostics(createDiagnostics({ root: instanceRoot, component: 'desktop', build, launchId: randomUUID() }));
  current = diagnostics;
  currentBuild = build;
  installCrashCapture(diagnostics, { interfaceVersion: 'protocol-1' });
  // Native crashes leave a minidump here and are never uploaded.
  app.setPath('crashDumps', join(instanceRoot, 'logs', 'crash', 'desktop-dumps'));
  crashReporter.start({ uploadToServer: false, compress: true });
  startMetrics(diagnostics, { gauges: { electron: electronReadings } });
  app.on('child-process-gone', (_, details) => {
    if (details.reason === 'clean-exit') return;
    const crashId = collectChildExit(instanceRoot, { component: 'renderer', pid: undefined, build, exitCode: details.exitCode, signal: details.reason,
      collectedBy: 'desktop' });
    diagnostics.note({ kind: 'crash', segment: 'electron-' + details.type.toLowerCase(), code: details.reason, reason: crashId });
  });
  diagnostics.note({ kind: 'process', segment: 'desktop', result: 'started' });
  return diagnostics;
}

export const desktopDiagnostics = () => current;

// Browser processes and the GPU by type: memory in bytes, CPU in percent.
function electronReadings() {
  const readings: Record<string, number> = {};
  for (const metric of app.getAppMetrics()) {
    const type = metric.type.toLowerCase().replace(/[^a-z]/g, '');
    readings[type + '.processes'] = (readings[type + '.processes'] ?? 0) + 1;
    readings[type + '.workingSetBytes'] = (readings[type + '.workingSetBytes'] ?? 0) + metric.memory.workingSetSize * 1024;
    readings[type + '.peakWorkingSetBytes'] = Math.max(readings[type + '.peakWorkingSetBytes'] ?? 0, metric.memory.peakWorkingSetSize * 1024);
    readings[type + '.cpuPercent'] = (readings[type + '.cpuPercent'] ?? 0) + metric.cpu.percentCPUUsage;
  }
  return readings;
}

// A renderer that went away is a crash of its own, with the reason Electron gives.
export function watchRenderer(contents: WebContents, instanceRoot: string) {
  contents.on('render-process-gone', (_, details) => {
    if (details.reason === 'clean-exit') return;
    const crashId = collectChildExit(instanceRoot, { component: 'renderer', pid: undefined, build: currentBuild, exitCode: details.exitCode,
      signal: details.reason, collectedBy: 'desktop' });
    current?.note({ kind: 'crash', segment: 'render-process-gone', code: details.reason, reason: crashId });
  });
}

// One forwarded request: a line in the operation log and a segment in the trace, both under the command id
// that also goes to the engine.
export async function forwarded<T>(method: string, commandId: string, kind: 'command' | 'query', run: () => Promise<T>,
  resultOf: (value: T) => string = () => kind === 'query' ? 'read' : 'ok'): Promise<T> {
  const diagnostics = current;
  if (!diagnostics) return run();
  const started = performance.now();
  const segment = diagnostics.span('desktop.' + kind, { commandId });
  let result = 'EFFECT_UNKNOWN';
  try {
    const value = await run();
    result = resultOf(value);
    return value;
  } catch (reason) {
    result = (reason as { error?: { code?: string } })?.error?.code ?? 'EFFECT_UNKNOWN';
    throw reason;
  } finally {
    diagnostics.op({ method, commandId, kind, result, durationMs: performance.now() - started });
    segment.end(result);
  }
}

// An owner action in steps: each step is its own segment under the action's command id, and the whole
// action is one more. Steps that ran before the command id existed are recorded with their own times.
// Creating a world: pick folder, connect, command to receipt, total.
export function ownerAction(name: string, startedAt = Date.now()) {
  const diagnostics = current;
  const begun = performance.now();
  const steps: { segment: string; start: number; end: number }[] = [];
  let open: { segment: string; start: number } | undefined;
  const close = (at: number) => { if (open) steps.push({ ...open, end: at }); open = undefined; };
  return {
    step(segment: string) { const at = Date.now(); close(at); open = { segment, start: at }; },
    end(commandId: string, result: string) {
      const at = Date.now();
      close(at);
      if (!diagnostics) return;
      for (const step of steps) diagnostics.span('desktop.' + name + '.' + step.segment, { commandId }, step.start).end('ok', { at: step.end });
      diagnostics.span('desktop.' + name, { commandId }, startedAt).end(result, { at });
      diagnostics.op({ method: 'desktop.' + name, commandId, kind: 'internal', result, durationMs: performance.now() - begun });
    },
  };
}

// What the renderer may report: a fault with its code and trimmed stack, or a timing. Nothing else
// from the page is written, and every field passes the same allowlist as the main process.
export function rendererReport(report: unknown) {
  const diagnostics = current;
  if (!diagnostics || typeof report !== 'object' || report === null) return;
  const value = report as Record<string, unknown>;
  const text = (key: string) => typeof value[key] === 'string' ? value[key] as string : undefined;
  if (value.kind === 'fault') {
    const category = faultCategories.includes(value.category as FaultCategory) ? value.category as FaultCategory : undefined;
    diagnostics.fault({ code: text('code') ?? 'RENDERER_ERROR', stack: text('stack') }, {
      ...(text('code') && { code: text('code')! }), ...(category && { category }), commandId: text('commandId'), correlationId: text('correlationId'),
      ...(text('segment') && { segment: 'renderer.' + text('segment') }), ...(text('method') && { method: text('method')! }),
    });
  } else if (value.kind === 'timing' && typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && text('segment')) {
    diagnostics.op({ method: 'renderer.' + text('segment'), commandId: text('commandId'), kind: 'internal',
      result: text('result') ?? 'ok', durationMs: value.durationMs });
  }
}
