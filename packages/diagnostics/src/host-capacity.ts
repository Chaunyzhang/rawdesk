import { readFile } from 'node:fs/promises';
import { release } from 'node:os';
import { isDeepStrictEqual } from 'node:util';

export const capacityGroups = [10, 50, 100] as const;
const rssTargetBytes = 512 * 1024 ** 2;
export type ExperimentBuild = {
  source: 'realSdk' | 'simulatedVendor';
  driverId: string;
  compatibilityVersion: string;
  sdkVersion: string;
  cliVersion: string;
  authMode: string;
  hostBuild: string;
  sessionConfiguration: string;
};

type GroupResult = {
  issues: string[]; peakRssBytes: number | null; load: unknown[]; continuity: unknown[]; sessions: number;
  distribution?: Record<'PreToolUse' | 'canUseTool', { samples: number; timeouts: number; unconfirmed: number; expired: number }>;
  planned: { request: { kind: string }; outcome: string; markerCount: number | null }[];
};
type CapacityReport = { schemaVersion: number; build: ExperimentBuild; os: string; osRelease: string; arch: string; groups: GroupResult[] };

function eligible(group: GroupResult) {
  if (!Array.isArray(group.issues) || group.issues.length ||
      typeof group.peakRssBytes !== 'number' || !(group.peakRssBytes > 0 && group.peakRssBytes <= rssTargetBytes) ||
      !Array.isArray(group.load) || group.load.length !== group.sessions ||
      !Array.isArray(group.continuity) || group.continuity.length !== group.sessions ||
      !Array.isArray(group.planned) || group.planned.length !== 3) return false;

  for (const kind of ['PreToolUse', 'canUseTool'] as const) {
    const stats = group.distribution?.[kind];
    if (!stats || !Number.isSafeInteger(stats.samples) || stats.samples <= 0 ||
        stats.timeouts !== 0 || stats.unconfirmed !== 0 || stats.expired !== 0) return false;
  }
  return group.planned.filter(item => item?.request?.kind === 'PreToolUse' &&
      item.outcome === 'answered' && item.markerCount === 1).length === 1 &&
    group.planned.filter(item => item?.request?.kind === 'canUseTool' &&
      item.outcome === 'answered' && item.markerCount === 1).length === 1 &&
    group.planned.filter(item => item?.request?.kind === 'PreToolUse' &&
      item.outcome === 'expired' && item.markerCount === 0).length === 1;
}

// Adapt the persisted evidence to Task-22's hostSessions(driverId, compatibilityVersion).
// A partial matrix, another build or local fixture supplies no allocation value.
export async function readHostCapacity(path: string, build: ExperimentBuild) {
  const raw: string | undefined = await readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (raw === undefined) return undefined;
  let report: CapacityReport;
  try { report = JSON.parse(raw); }
  catch (error) { if (error instanceof SyntaxError) return undefined; throw error; }
  if (report?.schemaVersion !== 1 || build.source !== 'realSdk' || !isDeepStrictEqual(report.build, build) ||
      report.os !== process.platform || report.osRelease !== release() || report.arch !== process.arch ||
      !Array.isArray(report.groups)) return undefined;

  const usable = new Map<number, boolean>();
  for (const group of report.groups) {
    if (!Number.isSafeInteger(group?.sessions) || group.sessions < 2) continue;
    usable.set(group.sessions, (usable.get(group.sessions) ?? true) && eligible(group));
  }
  if (!capacityGroups.every(size => usable.has(size))) return undefined;
  const sizes = [...usable].filter(([, passes]) => passes).map(([size]) => size);
  return sizes.length ? Math.max(...sizes) : undefined;
}
