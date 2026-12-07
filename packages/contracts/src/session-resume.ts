import { createHash } from 'node:crypto';
import type { ResumeEvidence, RoundOpenedV2, RuntimeIdentity } from '../generated/driver/types.js';

export type { ResumeEvidence } from '../generated/driver/types.js';
export type ResumeComparisonInput = Pick<RoundOpenedV2, 'runtime' | 'resumeEvidence'>;
export type ResumeComparison = 'compatible' | 'incompatible' | 'unverified';
export const resumeEvidenceReportVersion = 2;

// The old host replays its saved open verbatim. Keep its body and the new
// evidence in separate fields of the same original checkpoint record.
export function splitOpenedEvidence<T extends Pick<RoundOpenedV2, 'kind' | 'openRequestId' | 'resumeEvidence'>>(report: T) {
  const { resumeEvidence, ...opened } = report;
  return { opened, ...(resumeEvidence !== undefined && { resumeEvidence }) };
}

// The original writers hash JSON.stringify in insertion order, including the
// original spelling and order of arguments. Callers supply their original projection.
export function legacyConfigurationDigest(input: readonly unknown[] | Readonly<Record<string, unknown>>): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

function identified(runtime: RuntimeIdentity) {
  return runtime && [runtime.execution?.deviceId, runtime.execution?.instanceId, runtime.driverId, runtime.platform,
    runtime.accountRef, runtime.accountConfigVersion, runtime.configurationDigest].every(nonempty) &&
    (runtime.authMode === 'subscription' || runtime.authMode === 'apiKey');
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function verified(evidence: ResumeEvidence) {
  const digest = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  return evidence && evidence.version === 1 && nonempty(evidence.sourceRef) &&
    digest(evidence.executionDigest) && digest(evidence.authorizationDigest) &&
    Object.keys(evidence).every(key => ['version', 'executionDigest', 'authorizationDigest', 'sourceRef'].includes(key));
}

// Compare configuration at a session boundary. The holder still checks the
// actual program against the selected build, and fences the tree, session and generation.
export function compareResumeEvidence(original: ResumeComparisonInput, candidate: ResumeComparisonInput): ResumeComparison {
  const a = original.runtime, b = candidate.runtime;
  if (!identified(a) || !identified(b)) return 'unverified';
  if (a.execution.deviceId !== b.execution.deviceId || a.execution.instanceId !== b.execution.instanceId ||
      a.driverId !== b.driverId || a.platform !== b.platform || a.authMode !== b.authMode ||
      a.accountRef !== b.accountRef || a.accountConfigVersion !== b.accountConfigVersion) return 'incompatible';
  const left = original.resumeEvidence, right = candidate.resumeEvidence;
  if ((left !== undefined && !verified(left)) || (right !== undefined && !verified(right))) return 'unverified';
  if (left && right) return left.executionDigest === right.executionDigest &&
    left.authorizationDigest === right.authorizationDigest ? 'compatible' : 'incompatible';
  return a.configurationDigest === b.configurationDigest ? 'compatible' : 'incompatible';
}
