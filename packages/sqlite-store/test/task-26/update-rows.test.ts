import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { ActionResult, ApprovalConsumption, MergeTarget } from '@rawdesk/contracts/approval';
import type { SignedBaseline, SignedBuild } from '@rawdesk/contracts/update';
import { operations } from '@rawdesk/contracts/update/operations';
import { getValidator } from '@rawdesk/contracts/update/validate';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { baselinePaths, registerMergedUpdate } from '@rawdesk/command-runtime/update-ports';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';

// Swift CryptoKit signed these two canonical, key-ordered manifests with one ephemeral key.
const fixture = new URL('../../../../fixtures/upgrades/manifest-signatures.json', import.meta.url);
const { publicKeyX963Hex, baseline, build } = JSON.parse(readFileSync(fixture, 'utf8')) as {
  publicKeyX963Hex: string; baseline: SignedBaseline; build: SignedBuild;
};
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

it('verifies the baseline and build signature format with the instance public point', () => {
  const point = Buffer.from(publicKeyX963Hex, 'hex');
  expect(point.length).toBe(65);
  expect(point[0]).toBe(0x04);
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
    x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  for (const { manifest, proof } of [baseline, build]) {
    const message = Buffer.from(JSON.stringify(manifest));
    expect(proof.manifestDigest).toBe(sha256(message));
    expect(proof.publicKeyRef).toBe('sha256:' + sha256(point));
    expect(verify('sha256', message, { key: publicKey, dsaEncoding: 'der' }, Buffer.from(proof.signature, 'base64'))).toBe(true);
  }
  expect(getValidator('#/definitions/SignedBaseline')(baseline)).toBe(true);
  expect(getValidator('#/definitions/SignedBuild')(build)).toBe(true);
  expect(getValidator('#/definitions/BaselineManifest')({ ...baseline.manifest, bytesToSign: 'unrelated' })).toBe(false);
  const key = sha256(baseline.manifest.updateId);
  expect(baselinePaths(baseline.manifest.updateId)).toEqual({ directory: 'baselines/' + key, database: 'baselines/' + key + '/company.sqlite' });
});

it('registers one update for a consumed source-repository merge and binds its build to the first baseline', () => {
  const company = { deviceId: 'mac', instanceId: 'dev', companyId: 'studio' };
  const sourceRepository = build.manifest.sourceRepository;
  const target: MergeTarget = { kind: 'pullRequestMerge', pullRequest: { repository: sourceRepository, number: 1 },
    headSha: '1'.repeat(40), targetBranch: 'main', strategy: 'squash' };
  const consumption: ApprovalConsumption = { actionId: 'merge', consumptionId: 'consumed', decisionId: 'decision',
    approvalId: 'approval', commandId: 'command', consumedAtMs: 1, dispatchState: 'possiblySent' };
  const result: ActionResult = { actionId: 'merge', consumptionId: 'consumed', state: 'confirmed',
    evidenceRef: 'remote-result', resultCommit: build.manifest.sourceCommit };
  // The approval port supplies committed evidence. Update rows and all migration
  // constraints below use the real company database, including on replay.
  const evidence = new Map<string, Record<string, unknown>>([
    ['approvals.action/merge', { bindingDigest: '3'.repeat(64), binding: { actionId: 'merge', target } }],
    ['approvals.consumption/consumed', { ...consumption, newerField: { original: true } }],
    ['approvals.result/merge', result],
  ]);
  const db = openCompanyDatabase({ path: ':memory:', company });
  try {
    const read = db.prepare('SELECT version, value_json FROM current_rows WHERE domain = ? AND id = ?');
    const tx: TransactionReader = {
      company, commitSequence: 1, findReceipt: () => undefined,
      readRow({ domain, id }) {
        const value = evidence.get(domain + '/' + id);
        if (value) return { value, version: 1 };
        const row = read.get(domain, id);
        return row && { value: JSON.parse(String(row.value_json)), version: Number(row.version) };
      },
    };
    const insert = db.prepare('INSERT INTO current_rows(domain, id, version, value_json, commit_sequence) VALUES (?, ?, 1, ?, 1)');
    const put = (domain: string, id: string, value: object) => insert.run(domain, id, JSON.stringify(value));
    expect(registerMergedUpdate(tx, 'merge', 'unobserved', sourceRepository)).toBeUndefined();
    evidence.set('approvals.mergeBranch/merge', { defaultBranch: 'release' });
    expect(registerMergedUpdate(tx, 'merge', 'feature-merge', sourceRepository)).toBeUndefined();
    target.targetBranch = 'release';
    expect(registerMergedUpdate(tx, 'merge', 'foreign-update', 'example/other')).toBeUndefined();
    const updateId = baseline.manifest.updateId;
    const first = registerMergedUpdate(tx, 'merge', updateId, sourceRepository)!;
    expect(first.ticket.mergeReceipt.resultCommit).toBe(build.manifest.sourceCommit);
    expect(first.ticket.consumption).toHaveProperty('newerField', { original: true });
    const row = first.changes.rows![0]!;
    put(row.ref.domain, row.ref.id, row.next.value);
    expect(registerMergedUpdate(tx, 'merge', 'second-notification', sourceRepository)).toEqual({ ticket: first.ticket, changes: {} });
    expect(registerMergedUpdate(tx, 'merge', updateId, 'example/other')).toBeUndefined();

    put('runtime.baseline', updateId, baseline);
    const replacement = { ...baseline, proof: { ...baseline.proof, manifestDigest: '6'.repeat(64) } };
    expect(() => db.prepare("UPDATE current_rows SET value_json = ? WHERE domain = 'runtime.baseline' AND id = ?")
      .run(JSON.stringify(replacement), updateId)).toThrow(/already recorded/);
    expect(tx.readRow({ domain: 'runtime.baseline', id: updateId })?.value).toEqual(baseline);
    const putBuild = (changes: Partial<SignedBuild['manifest']>) => put('runtime.build', updateId, {
      ...build, manifest: { ...build.manifest, ...changes },
    });
    expect(() => putBuild({ sourceCommit: target.headSha })).toThrow(/does not match/);
    expect(() => putBuild({ sourceRepository: 'example/other' })).toThrow(/does not match/);
    expect(() => putBuild({ update: { updateId, firstBaselineDigest: replacement.proof.manifestDigest } })).toThrow(/does not match/);
    putBuild({});
  } finally {
    db.close();
  }
});

it('validates the supervisor requests and requires selection and activation evidence for an activated result', () => {
  const instance = { deviceId: 'mac', instanceId: 'dev' };
  for (const [method, spec] of Object.entries(operations)) {
    expect(getValidator()({ protocolMajor: 1, commandId: method, target: instance, method, params: {} })).toBe(true);
    expect(getValidator(spec.result)({ instance, stage: 'idle' })).toBe(true);
    expect(getValidator(spec.result)({ instance, stage: 'activated', updateId: 'update-one' })).toBe(false);
  }
});
