import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { canonicalJson } from '@rawdesk/contracts/base';
import { desktopEnrollmentBytes, ownerChallengeBytes, settingsChallengeRequest, type OwnerChallenge } from '@rawdesk/contracts/owner';
import { inspectChallenge } from '../../../src/native-owner/challenge.js';
import { ownerReply } from '../../../src/native-owner/helper.js';
import { createSystemKeys } from '../../../src/native-owner/key-agent.js';
import { registeredControl } from '../../../src/native-owner/registration.js';
import { bindOwnerClient } from '../../../src/native-owner/service.js';

const config = { address: { deviceId: '笔记本', instanceId: 'test' }, kind: 'test' as const, mode: 'company' as const };
const target = { ...config.address, companyId: 'studio' };
const scope = { kind: 'business', scopeId: '销售', currency: 'USD' };
const grant = { businessId: '销售', execution: config.address, credentialRef: '报价', granted: true };
const params = { changes: [
  { method: 'budget.setLimit', expectedVersion: 3, before: { limit: { scope, limit: 2500000 } }, params: { limit: { scope, limit: null } } },
  { method: 'approvals.setRules', expectedVersion: 0, before: { rules: [] },
    params: { rules: [{ ruleId: 'r', operation: 'git.merge', repository: 'studio/web', targetBranch: 'main' }] } },
  { method: 'privacy.setGrant', expectedVersion: 0, before: { grant: { ...grant, granted: false } }, params: { grant } },
  { method: 'notifications.configure', expectedVersion: 0, before: { enabled: false, sound: false }, params: { enabled: true, sound: true } },
] };
const details = canonicalJson({ method: 'owner.applySettings', target, params });
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const request = settingsChallengeRequest(target, details, hash(details));
const challenge = canonicalJson({ request, kind: 'settings', challengeId: 'n', controlId: 'owner', company: target, expiresAtMs: Number.MAX_SAFE_INTEGER });
const expected = [
  '保存公司「studio」的设置',
  '业务「销售」预算上限从2.5 USD改为不限',
  '需要本人批准的操作从「无」改为「合并代码，仓库 studio/web，分支 main」',
  '业务「销售」在设备「笔记本」的实例「test」使用凭据「报价」从不允许改为允许',
  '系统通知从关改为开，声音从关改为开',
].join('\n');

it('reviews every signed setting in the native Windows/Linux embedded program', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-i13-embed-'));
  try {
    const header = join(dir, 'review.h');
    execFileSync(process.execPath, [fileURLToPath(new URL('../../../native/owner/embed-review.cjs', import.meta.url)), header]);
    const source = readFileSync(header, 'utf8').split('R"RAWOWNER(')[1]!.split(')RAWOWNER"')[0]!;
    const review = runInNewContext(source);
    expect(review(canonicalJson(config), 'owner', challenge, details, hash(details), '', hash('')).prompt).toBe(expected);
    expect(inspectChallenge(config, 'owner', { challenge, details }).prompt).toBe(expected);
    const edited = details.replace('2500000', '3500000');
    expect(() => review(canonicalJson(config), 'owner', challenge, edited, hash(edited), '', hash(''))).toThrow('OWNER_DIGEST_MISMATCH');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it.runIf(process.platform === 'darwin')('reviews the same bytes in the macOS signed-helper verifier for both desktop and CLI', () => {
  const bin = fileURLToPath(new URL('../../../target/test/task-s1owner/confirmation-proof', import.meta.url));
  const review = (input: Record<string, unknown>) => JSON.parse(execFileSync(bin, { input: JSON.stringify({ challenge, ...input }), encoding: 'utf8' }));
  const accepted = { prompt: expected, bytes: Buffer.from(challenge).toString('base64'), signed: true };
  expect(review({ packet: { details } })).toEqual(accepted);
  expect(review({ shown: hash(details) })).toEqual(accepted);
  expect(review({ shown: hash(details), presenceError: 'OWNER_CANCELLED' })).toMatchObject({ signed: false, error: 'OWNER_CANCELLED' });
  expect(review({ packet: { details: details.replace('2500000', '3500000') } })).toMatchObject({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
  const { kind, ...legacy } = JSON.parse(challenge);
  expect(review({ challenge: canonicalJson(legacy), shown: hash(details) })).toMatchObject({ signed: false });
});

it.runIf(process.platform === 'darwin')('enrolls a desktop credential and signs a batch in the compiled Windows/Linux addon with a temporary test vault', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-i13-vault-'));
  try {
    const root = join(dir, 'test'), approval = join(dir, 'approved'), review = join(dir, 'review');
    mkdirSync(root);
    const sources = fileURLToPath(new URL('../../../native/owner/', import.meta.url));
    execFileSync(process.execPath, [join(sources, 'embed-review.cjs'), join(dir, 'review-source.h')]);
    const addon = join(dir, 'owner.node');
    execFileSync('xcrun', ['clang++', '-std=c++20', '-bundle', '-undefined', 'dynamic_lookup',
      '-I' + join(dirname(process.execPath), '../include/node'), '-I' + sources, '-I' + dir,
      '-DI13_APPROVAL=' + JSON.stringify(approval), '-DI13_REVIEW=' + JSON.stringify(review), join(sources, 'binding.cc'),
      fileURLToPath(new URL('test-vault.cc', import.meta.url)), '-o', addon]);
    const keys = createSystemKeys(createRequire(import.meta.url)(addon));
    const client = bindOwnerClient(config, root, { invoke: async (_exe, args, input) => ownerReply(args.slice(1), input, () => keys) });
    const credentialDigest = createHash('sha256').update(randomBytes(32)).digest('hex');
    await expect(client.enrollDesktop(credentialDigest)).rejects.toThrow('OWNER_CANCELLED');
    writeFileSync(approval, '');
    const enrollment = await client.enrollDesktop(credentialDigest);
    const registered = registeredControl(root);
    expect(enrollment).toMatchObject(registered.record);
    expect(verify('sha256', Buffer.from(desktopEnrollmentBytes(enrollment.controlId, credentialDigest)), registered.publicKey,
      Buffer.from(enrollment.endorsement, 'base64'))).toBe(true);
    const original: OwnerChallenge = { ...JSON.parse(challenge), controlId: enrollment.controlId };
    const proof = await client.confirm(original, details);
    expect(verify('sha256', ownerChallengeBytes(original), registered.publicKey, Buffer.from(proof.signature, 'base64'))).toBe(true);
    const enrollmentPrompt = '登记当前 RawDesk 桌面，允许它直接修改预算。凭据授权和不可逆操作仍需本人确认。';
    expect(readFileSync(review, 'utf8')).toBe([enrollmentPrompt, enrollmentPrompt, expected, ''].join('\n'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
