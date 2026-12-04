import { isDeepStrictEqual } from 'node:util';
import type { RoundRef } from '@rawdesk/contracts/round';
import type { SkillRef } from '@rawdesk/contracts/organization';

type Row = { version: number; value: Record<string, unknown> };
type Ref = { domain: string; id: string };
type Reader = { readRow(ref: Ref): Row | undefined };

type SubmittedSettings = {
  selectionId: string; relationVersion: number; settingsVersion: string; promptDigest: string;
  relations: readonly unknown[]; skills: readonly (SkillRef & { installedPath: string })[];
};

function write(tx: Reader, ref: Ref, value: Record<string, unknown>) {
  const row = tx.readRow(ref);
  if (row && isDeepStrictEqual(row.value, value)) return [];
  return [{ ref, expectedVersion: row?.version ?? 0, next: { version: (row?.version ?? 0) + 1, value } }];
}

const submissionRef = (attemptId: string) => ({ domain: 'occupancy.submittedSettings', id: attemptId });

export function saveRoleRelations(tx: Reader, input: Pick<SubmittedSettings, 'selectionId' | 'relations' | 'relationVersion'>) {
  const { selectionId, relations, relationVersion } = input;
  return { rows: write(tx, { domain: 'occupancy.roleRelations', id: selectionId }, { relations, relationVersion }) };
}

export function submitSettings(tx: Reader & { commitSequence: number }, round: RoundRef, input: SubmittedSettings) {
  const { selectionId, relationVersion, settingsVersion, promptDigest, skills } = input;
  const ref = submissionRef(round.attemptId);
  const submission = { round, selectionId, relationVersion, settingsVersion, promptDigest,
    skills: skills.map(({ packageId, version, installedPath }) => ({ packageId, version, installedPath })) };
  const prior = tx.readRow(ref);
  if (prior && !isDeepStrictEqual(prior.value, { ...submission, submittedAt: prior.value.submittedAt })) throw new Error('Attempt already has different submitted settings');
  if (prior) return { rows: [] };
  return { rows: [...write(tx, ref, { ...submission, submittedAt: tx.commitSequence }),
    ...saveRoleRelations(tx, input).rows] };
}

export type SettingsEvidence =
  | { kind: 'applied'; promptDigest: string; sourceRef: string }
  | { kind: 'skillRead'; skill: SkillRef; installedPath: string; sourceRef: string };

function appliedEvidence(tx: Reader, round: RoundRef, submission: Record<string, unknown>) {
  const keys = [submission.selectionId, round.occupancyGeneration, submission.settingsVersion, submission.relationVersion, submission.promptDigest];
  const domain = 'occupancy.appliedSettings';
  const ref = { domain, id: JSON.stringify([...keys, round.sessionId]) };
  const prior = tx.readRow(ref);
  if (prior) return { ref, prior };
  const legacy = tx.readRow({ domain, id: JSON.stringify(keys) });
  const first = legacy?.value.firstRound as RoundRef | undefined;
  return { ref, prior: first?.sessionId === round.sessionId ? legacy : undefined };
}

// Driver adapters submit a confirmed observation for the original attempt. Installing a
// package or passing a prompt to a launcher supplies neither kind of observation.
export function recordSettingsEvidence(tx: Reader, round: RoundRef, evidence: SettingsEvidence) {
  const submitted = tx.readRow(submissionRef(round.attemptId));
  if (!submitted || !isDeepStrictEqual(submitted.value.round, round) || !evidence.sourceRef) throw new Error('Unknown settings evidence source');
  if (evidence.kind === 'skillRead') {
    const skills = submitted.value.skills as SubmittedSettings['skills'];
    if (!skills.some(s => s.packageId === evidence.skill.packageId && s.version === evidence.skill.version &&
        s.installedPath === evidence.installedPath)) throw new Error('Read does not match a submitted Skill');
    return { rows: write(tx, { domain: 'occupancy.skillRead', id: JSON.stringify([round.attemptId, evidence.sourceRef]) }, { round, ...evidence }) };
  }
  if (evidence.promptDigest !== submitted.value.promptDigest) throw new Error('Observed prompt differs from the submitted prompt');
  const { ref, prior } = appliedEvidence(tx, round, submitted.value);
  if (prior && Number(prior.value.submittedAt) <= Number(submitted.value.submittedAt)) return { rows: [] };
  return { rows: write(tx, ref, { firstRound: round, sourceRef: evidence.sourceRef, submittedAt: submitted.value.submittedAt }) };
}

export function settingsStatus(tx: Reader, round: RoundRef) {
  const submission = tx.readRow(submissionRef(round.attemptId));
  if (!submission || !isDeepStrictEqual(submission.value.round, round)) return;
  const applied = appliedEvidence(tx, round, submission.value).prior;
  return applied ? { status: '已生效' as const, firstRound: applied.value.firstRound as RoundRef, sourceRef: applied.value.sourceRef } :
    { status: '已提交，生效待证' as const };
}
