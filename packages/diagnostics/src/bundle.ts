import { createWriteStream } from 'node:fs';
import { readdir, rename, stat } from 'node:fs/promises';
import { arch, platform, release, userInfo } from 'node:os';
import { join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import { looksSecret, scrubText } from './fields.js';
import { readCrashes } from './crash.js';
import { present, readLines } from './query.js';
import { streamDir, type Stream } from './sink.js';

// Only diagnostics go in: operation logs, traces, hourly metric summaries, crash
// summaries, and version and platform facts. Raw protocol, chat and business
// material live elsewhere and are never read here.
export interface BundleOptions { since: number; until: number; build?: string }

export interface BundlePreview {
  since: string;
  until: string;
  files: { name: string; bytes: number; from: string; to: string }[];
  totalBytes: number;
}

const included: { stream: Stream; low: boolean }[] = [{ stream: 'ops', low: true }, { stream: 'trace', low: true }, { stream: 'metrics', low: false }];

export async function previewBundle(root: string, options: BundleOptions): Promise<BundlePreview> {
  const first = new Date(options.since).toISOString().slice(0, 10);
  const last = new Date(options.until).toISOString().slice(0, 10);
  const files: BundlePreview['files'] = [];
  for (const { stream, low } of included) {
    const base = streamDir(root, stream);
    for (const component of await readdir(base).catch(() => [] as string[])) {
      for (const name of await readdir(join(base, component)).catch(() => [] as string[])) {
        const day = name.slice(0, 10);
        if (!name.endsWith('.jsonl') || day < first || day > last || (!low && name.includes('.low'))) continue;
        const bytes = (await stat(join(base, component, name)).catch(() => undefined))?.size ?? 0;
        files.push({ name: relative(join(root, 'logs'), join(base, component, name)).split('\\').join('/'), bytes, from: day, to: day });
      }
    }
  }
  for (const crash of readCrashes(root, options.since)) {
    if (Date.parse(crash.time) > options.until) continue;
    files.push({ name: 'crash/' + crash.component + '/' + crash.crashId + '.json', bytes: JSON.stringify(crash).length, from: crash.time.slice(0, 10), to: crash.time.slice(0, 10) });
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  return { since: new Date(options.since).toISOString(), until: new Date(options.until).toISOString(), files,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0) };
}

function userNames() {
  try { const name = userInfo().username; return name && name.length > 2 ? [name] : []; } catch { return []; }
}

// Last line of defence after the allowlist: scrub again and drop anything still shaped like a secret or the account name.
export function finalScan(text: string, names = userNames()) {
  let out = scrubText(text);
  for (const name of names) out = out.split(name).join('~');
  return looksSecret(out) ? out.replace(/[A-Za-z0-9+/_-]{32,}/g, '[redacted]') : out;
}

// Every line carries its own build, so the header names one only when the caller knows it.
async function* bundleLines(root: string, options: BundleOptions) {
  const names = userNames();
  const emit = (value: unknown) => finalScan(JSON.stringify(value), names) + '\n';
  yield emit({ bundle: 'rawdesk-diagnostics', version: 1, createdAt: new Date().toISOString(), since: new Date(options.since).toISOString(),
    until: new Date(options.until).toISOString(), ...(options.build && { build: options.build }), platform: platform(), release: release(), arch: arch(),
    node: process.versions.node });
  for (const { stream, low } of included) {
    for await (const line of readLines(root, stream, { since: options.since, until: options.until }, low)) {
      if (stream === 'metrics' && line.kind === 'sample') continue;
      yield emit({ stream, ...present(line), ...(stream === 'metrics' && typeof line.hour === 'string' && { hour: line.hour }) });
    }
  }
  for (const crash of readCrashes(root, options.since)) {
    if (Date.parse(crash.time) <= options.until) yield emit({ stream: 'crash', ...crash });
  }
}

export async function exportBundle(root: string, file: string, options: BundleOptions) {
  const temp = file + '.partial';
  await pipeline(Readable.from(bundleLines(root, options)), createGzip(), createWriteStream(temp, { mode: 0o600, flags: 'wx' }));
  await rename(temp, file);
  return { file, bytes: (await stat(file)).size };
}
