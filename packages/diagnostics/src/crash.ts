import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanFields, errorFields, type Component } from './fields.js';
import type { Diagnostics } from './log.js';
import { dayOf, streamDir } from './sink.js';

export interface CrashSummary {
  crashId: string;
  time: string;
  component: Component;
  build: string;
  interfaceVersion?: string;
  pid: number;
  launchId?: string;
  origin: string;
  code?: string;
  at?: string;
  stack?: string;
  exitCode?: number | null;
  signal?: string | null;
  lastSequence?: number;
  collectedBy?: Component;
  collectedAt?: string;
}

const crashIdPattern = /^[a-z-]+-\d+-[0-9a-f]{8}$/;

function crashFile(root: string, component: string, time: string, crashId: string) {
  return join(streamDir(root, 'crash', component), time.slice(0, 10) + '-' + crashId + '.json');
}

// Written synchronously: the process is about to go away.
function store(root: string, summary: CrashSummary) {
  const dir = streamDir(root, 'crash', summary.component);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = crashFile(root, summary.component, summary.time, summary.crashId);
  const temp = file + '.' + randomBytes(4).toString('hex');
  writeFileSync(temp, JSON.stringify(summary, null, 1) + '\n', { mode: 0o600 });
  renameSync(temp, file);
  return file;
}

const clean = (summary: CrashSummary): CrashSummary => {
  const fields = cleanFields({ callId: summary.launchId, code: summary.code, at: summary.at, stack: summary.stack, result: summary.origin,
    reason: summary.signal ?? undefined });
  return { crashId: summary.crashId, time: summary.time, component: summary.component, build: cleanFields({ result: summary.build }).result ?? 'unknown',
    ...(summary.interfaceVersion && { interfaceVersion: cleanFields({ result: summary.interfaceVersion }).result }),
    pid: summary.pid, ...(fields.callId && { launchId: fields.callId }), origin: fields.result ?? 'unknown',
    ...(fields.code && { code: fields.code }), ...(fields.at && { at: fields.at }), ...(fields.stack && { stack: fields.stack }),
    ...(summary.exitCode !== undefined && { exitCode: summary.exitCode }), ...(summary.signal !== undefined && { signal: fields.reason ?? null }),
    ...(Number.isSafeInteger(summary.lastSequence) && { lastSequence: summary.lastSequence }),
    ...(summary.collectedBy && { collectedBy: summary.collectedBy, collectedAt: summary.collectedAt }) } as CrashSummary;
};

export const newCrashId = (component: Component, pid: number) => component + '-' + pid + '-' + randomBytes(4).toString('hex');

export interface CrashCapture { interfaceVersion?: string; lastSequence?: () => number | undefined; now?: () => number }

// A monitor, not a handler: the process still dies exactly as it would have.
// The summary and anything still queued are on disk before it does.
export function installCrashCapture(diagnostics: Diagnostics, capture: CrashCapture = {}) {
  const now = capture.now ?? Date.now;
  const onCrash = (error: unknown, origin: string) => {
    try {
      const { component, build, launchId } = diagnostics.identity;
      const fields = errorFields(error);
      let lastSequence: number | undefined;
      try { lastSequence = capture.lastSequence?.(); } catch { /* best effort */ }
      const summary = clean({ crashId: newCrashId(component, process.pid), time: new Date(now()).toISOString(), component, build,
        ...(capture.interfaceVersion && { interfaceVersion: capture.interfaceVersion }), pid: process.pid, launchId, origin,
        code: fields.code, ...(fields.at && { at: fields.at }), ...(fields.stack && { stack: fields.stack }),
        ...(lastSequence !== undefined && { lastSequence }) });
      store(diagnostics.root, summary);
      diagnostics.note({ kind: 'crash', code: summary.code, at: summary.at, callId: summary.crashId, result: origin });
      diagnostics.flushSync();
    } catch { /* never mask the original crash */ }
  };
  process.on('uncaughtExceptionMonitor', onCrash);
  return () => { process.off('uncaughtExceptionMonitor', onCrash); };
}

export interface ChildExit {
  component: Component;
  pid: number | undefined;
  launchId?: string;
  build: string;
  exitCode: number | null;
  signal: NodeJS.Signals | string | null;
  collectedBy: Component;
  // An exit the parent asked for is not a crash.
  expected?: boolean;
  now?: number;
}

// The parent picks up a child's death. If the child managed to write its own
// summary, the exit evidence is added to it; otherwise a summary is made from the
// exit alone. Returns the crash id for crashRef, or undefined for a clean exit.
export function collectChildExit(root: string, exit: ChildExit): string | undefined {
  if (exit.expected || (exit.exitCode === 0 && !exit.signal)) return undefined;
  const now = exit.now ?? Date.now();
  try {
    const dir = streamDir(root, 'crash', exit.component);
    const today = dayOf(now);
    let existing: { file: string; summary: CrashSummary } | undefined;
    if (exit.pid !== undefined) {
      for (const name of safeList(dir).filter(name => name.startsWith(today) || name.startsWith(dayOf(now - 86_400_000)))) {
        if (!name.includes('-' + exit.component + '-' + exit.pid + '-')) continue;
        const summary = JSON.parse(readFileSync(join(dir, name), 'utf8')) as CrashSummary;
        if (summary.exitCode === undefined && summary.pid === exit.pid) existing = { file: join(dir, name), summary };
      }
    }
    const collected = { exitCode: exit.exitCode, signal: exit.signal, collectedBy: exit.collectedBy, collectedAt: new Date(now).toISOString() };
    const summary = clean(existing ? { ...existing.summary, ...collected } : {
      crashId: newCrashId(exit.component, exit.pid ?? 0), time: new Date(now).toISOString(), component: exit.component, build: exit.build,
      pid: exit.pid ?? 0, ...(exit.launchId && { launchId: exit.launchId }), origin: 'exit', ...collected });
    store(root, summary);
    return summary.crashId;
  } catch { return undefined; }
}

function safeList(dir: string) { try { return readdirSync(dir); } catch { return []; } }

export function readCrashes(root: string, since?: number): CrashSummary[] {
  const base = streamDir(root, 'crash');
  const out: CrashSummary[] = [];
  for (const component of safeList(base)) {
    for (const name of safeList(join(base, component))) {
      if (!name.endsWith('.json')) continue;
      try {
        const summary = JSON.parse(readFileSync(join(base, component, name), 'utf8')) as CrashSummary;
        if (since === undefined || Date.parse(summary.time) >= since) out.push(summary);
      } catch { /* a torn file is skipped */ }
    }
  }
  return out.sort((a, b) => b.time.localeCompare(a.time));
}

export const isCrashId = (value: string) => crashIdPattern.test(value);
