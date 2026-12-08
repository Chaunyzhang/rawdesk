import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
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
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../../scripts/build.mjs';

const config = { address: { deviceId: '笔记本', instanceId: 'test' }, kind: 'test' as const, mode: 'world' as const };
const target = { ...config.address, worldId: 'studio' };
const scope = { kind: 'node', scopeId: '销售', currency: 'USD' };
const grant = { scope: 'node', worldId: target.worldId, scopeId: '销售', execution: config.address, credentialRef: '报价', granted: true };
const worldGrant = { scope: 'world', worldId: target.worldId, execution: config.address, credentialRef: '报价', granted: true };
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
const challenge = canonicalJson({ request, kind: 'settings', challengeId: 'n', controlId: 'owner', world: target, expiresAtMs: Number.MAX_SAFE_INTEGER });
const expected = [
  '保存世界「studio」的设置',
  '节点「销售」预算上限从2.5 USD改为不限',
  '需要本人批准的操作从「无」改为「合并代码，仓库 studio/web，分支 main」',
  '节点「销售」在设备「笔记本」的实例「test」使用凭据「报价」从不允许改为允许',
  '系统通知从关改为开，声音从关改为开',
].join('\n');

// Both native programs receive these exact bytes directly, bypassing client-side schema checks.
function reviewCases() {
  const envelope = JSON.parse(challenge);
  const batch = (changes: unknown[], extraParams = {}) => {
    const text = canonicalJson({ method: 'owner.applySettings', target, params: { changes, ...extraParams } });
    return { details: text, challenge: canonicalJson({ ...envelope, request: settingsChallengeRequest(target, text, hash(text)) }) };
  };
  function single(scope: object, targetId: string, limit: unknown = null, world = target) {
    const method = 'budget.setLimit', details = canonicalJson({ method, target: world, expectedVersion: 3, params: { limit: { scope, limit } } });
    return { details, challenge: canonicalJson({ world, controlId: 'owner', challengeId: 'n', expiresAtMs: Number.MAX_SAFE_INTEGER,
      request: { operation: method, targetVersion: 3, targetId, operationDigest: hash(details) } }) };
  }
  const worldScope = { ...scope, kind: 'world', scopeId: 'studio' };
  const window = { kind: 'accountWindow', scopeId: '甲', windowId: '每周' };
  const one = single(worldScope, 'budget.limit:world:studio');
  const title = '世界「studio」的预算设置（实例「test」，版本 3）\n';
  const edit = { method: 'notifications.configure', expectedVersion: 0, before: { enabled: false, sound: false },
    params: { enabled: true, sound: true } };
  const rule = { ruleId: '条件', operation: 'git.merge', parameters: { '2': 'b', '10': 'a', prefix: '' } };
  const reviewRule = { method: 'approvals.setRules', expectedVersion: 1, before: { rules: [] }, params: { rules: [rule] } };
  const grantEdit = (from: object, to: object = grant) => ({ method: 'privacy.setGrant', expectedVersion: 1,
    before: { grant: from }, params: { grant: to } });
  const devGrant = { ...grant, execution: { ...grant.execution, instanceId: 'dev-84a3c0eb-4d55-4ae3-bd9c-ca060927e855' } };
  const uuid = '84a3c0eb-4d55-4ae3-bd9c-ca060927e855';
  const accepted = [
    { ...single({ ...worldScope, scopeId: uuid }, 'budget.limit:world:' + uuid, null, { ...target, worldId: uuid }),
      prompt: '所选世界的预算设置（实例「test」，版本 3）\n世界预算上限改为不限' },
    { ...one, prompt: title + '世界预算上限改为不限' },
    { ...single(scope, 'budget.limit:node:销售', 'unlimited'), prompt: title + '节点「销售」预算上限改为不限' },
    { ...single(window, 'budget.limit:accountWindow:甲:每周'), prompt: title + 'Agent「甲」的「每周」额度上限改为不限' },
    { ...batch([reviewRule]), prompt: '保存世界「studio」的设置\n需要本人批准的操作从「无」改为「合并代码，10为a，2为b，prefix为空文本」' },
    { ...batch([grantEdit({ ...devGrant, granted: false }, { ...devGrant, resourceKind: 'credential' })]),
      prompt: '保存世界「studio」的设置\n节点「销售」在设备「笔记本」的实例「开发实例」使用凭据「报价」从不允许改为允许' },
    { ...batch([grantEdit({ ...worldGrant, granted: false }, worldGrant)]),
      prompt: '保存世界「studio」的设置\n世界「studio」在设备「笔记本」的实例「test」使用凭据「报价」从不允许改为允许' },
  ];
  const singleEnvelope = JSON.parse(one.challenge);
  accepted.push({ ...one, challenge: canonicalJson({ ...singleEnvelope, extra: ['future', 1] }), prompt: title + '世界预算上限改为不限' });
  const extraDetails = canonicalJson({ ...JSON.parse(details), extra: true });
  const invalid = [
    single(worldScope, 'budget.limit:world:别家'), single({ ...worldScope, scopeId: '别家' }, 'budget.limit:world:别家'),
    single(window, 'budget.limit:accountWindow:甲:每天'), single({ ...scope, kind: 'accountMoney' }, 'budget.limit:accountMoney:销售'),
    single({ ...scope, kind: 'accountCredits' }, 'budget.limit:accountCredits:销售'),
    { ...one, challenge: canonicalJson({ ...JSON.parse(one.challenge), kind: 'settings' }) },
    { ...one, challenge: canonicalJson({ ...singleEnvelope, request: { ...singleEnvelope.request, extra: true } }) },
    { ...one, challenge: canonicalJson({ ...singleEnvelope, device: config.address }) },
    { details: extraDetails, challenge: canonicalJson({ ...envelope, request: settingsChallengeRequest(target, extraDetails, hash(extraDetails)) }) },
    batch([edit], { extra: 1 }), batch([{ ...edit, extra: 1 }]), batch([{ ...edit, expectedVersion: undefined }]),
    batch([{ ...edit, expectedVersion: true }]), batch([{ ...edit, expectedVersion: 1.5 }]),
    batch([{ ...edit, before: { enabled: 'false', sound: 0 } }]), batch([{ ...edit, params: { ...edit.params, extra: true } }]),
    batch([{ ...params.changes[0], before: { limit: { scope: window, limit: 8000 } } }]),
    batch([{ ...params.changes[0], params: { limit: { scope: { ...scope, currency: 'EUR' }, limit: 0 } } }]),
    batch([{ ...params.changes[0], before: { limit: { scope, limit: 0, extra: true } } }]),
    batch([{ ...params.changes[0], params: { limit: { scope: { ...scope, kind: 'accountCredits' }, limit: 0, creditsEnabled: 'false' } },
      before: { limit: { scope: { ...scope, kind: 'accountCredits' }, limit: 0 } } }]),
    ...[{ scopeId: '别处' }, { worldId: '别处' }, { scope: 'world' }, { execution: { ...grant.execution, deviceId: '别机' } },
      { execution: { ...grant.execution, instanceId: '别处' } }, { credentialRef: '别的凭据' }, { resourceKind: 'browserIdentity' },
      { granted: 'false' }, { resourceKind: '未知' }, { businessId: '销售' }, { extra: true }].map(patch => batch([grantEdit({ ...grant, ...patch })])),
    batch([grantEdit(worldGrant, grant)]),
    batch([grantEdit({ ...worldGrant, scope: 'world' }, { ...worldGrant, scope: 'business' })]),
    batch([grantEdit({ ...grant, credentialRef: '' }, { ...grant, credentialRef: '' })]),
    batch([{ ...reviewRule, params: { rules: [{ ...rule, extra: true }] } }]),
  ];
  return { accepted, invalid };
}

it('reviews every signed setting in the native Windows/Linux embedded program', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-i13-embed-'));
  try {
    const header = join(dir, 'review.h');
    execFileSync(process.execPath, [fileURLToPath(new URL('../../../native/owner/embed-review.cjs', import.meta.url)), header]);
    const declaration = readFileSync(header, 'utf8').split('static constexpr char enrollmentSource')[0]!;
    const chunks = Array.from(declaration.matchAll(/R"RAWOWNER\(([\s\S]*?)\)RAWOWNER"/g), match => match[1]!);
    expect(Math.max(...chunks.map(chunk => Buffer.byteLength(chunk)))).toBeLessThan(16380);
    const source = chunks.join('');
    const swift = join(dir, 'EmbeddedSettingsReview.swift');
    execFileSync(process.execPath, [fileURLToPath(new URL('../../../native/owner/embed-review.cjs', import.meta.url)), '--swift', swift]);
    expect(readFileSync(swift, 'utf8')).toBe(readFileSync(new URL('../../../native/macos/key-agent/Sources/RawDeskKeyAgent/EmbeddedSettingsReview.swift', import.meta.url), 'utf8').replace(/\r\n/g, '\n'));
    const review = runInNewContext(source);
    expect(review(canonicalJson(config), 'owner', challenge, details, hash(details), '', hash('')).prompt).toBe(expected);
    expect(inspectChallenge(config, 'owner', { challenge, details }).prompt).toBe(expected);
    const { accepted, invalid } = reviewCases();
    for (const c of accepted) expect(review(canonicalJson(config), 'owner', c.challenge, c.details, hash(c.details), '', hash('')).prompt).toBe(c.prompt);
    for (const c of invalid) expect(() => review(canonicalJson(config), 'owner', c.challenge, c.details, hash(c.details), '', hash('')), c.details).toThrow();
    const edited = details.replace('2500000', '3500000');
    expect(() => review(canonicalJson(config), 'owner', challenge, edited, hash(edited), '', hash(''))).toThrow('OWNER_DIGEST_MISMATCH');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it.runIf(process.platform === 'darwin')('reviews the same bytes in the macOS signed-helper verifier for both desktop and CLI', () => {
  const bin = testFixture('confirmation-proof');
  const review = (input: Record<string, unknown>) => JSON.parse(execFileSync(bin, { input: JSON.stringify({ challenge, ...input }), encoding: 'utf8' }));
  const accepted = { prompt: expected, bytes: Buffer.from(challenge).toString('base64'), signed: true };
  expect(review({ packet: { details } })).toEqual(accepted);
  expect(review({ shown: hash(details) })).toEqual(accepted);
  expect(review({ shown: hash(details), presenceError: 'OWNER_CANCELLED' })).toMatchObject({ signed: false, error: 'OWNER_CANCELLED' });
  expect(review({ packet: { details: details.replace('2500000', '3500000') } })).toMatchObject({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
  const vectors = reviewCases();
  for (const c of vectors.accepted) {
    expect(review({ challenge: c.challenge, packet: { details: c.details } })).toEqual({
      signed: true, bytes: Buffer.from(c.challenge).toString('base64'), prompt: c.prompt });
  }
  for (const c of vectors.invalid) {
    const refused = review({ challenge: c.challenge, packet: { details: c.details } });
    expect(refused, c.details).toMatchObject({ signed: false, error: expect.any(String) });
    expect(refused).not.toHaveProperty('prompt');
  }
  const extended = canonicalJson({ ...JSON.parse(challenge), extra: ['future', 1] });
  const proof = review({ challenge: extended, shown: hash(details), signWithTestKey: true });
  const point = Buffer.from(proof.publicKey, 'base64');
  const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
    x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  expect(proof.prompt).toBe(expected);
  expect(verify('sha256', Buffer.from(extended), key, Buffer.from(proof.signature, 'base64'))).toBe(true);
  expect(verify('sha256', Buffer.from(challenge), key, Buffer.from(proof.signature, 'base64'))).toBe(false);
  const single = vectors.accepted.find(c => JSON.parse(c.challenge).extra)!;
  expect(review({ challenge: single.challenge, shown: hash(single.details) })).toEqual({
    signed: true, bytes: Buffer.from(single.challenge).toString('base64'),
    prompt: '确认 budget.setLimit，目标 budget.limit:world:studio，版本 3（实例 test）',
  });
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
    const original = { ...JSON.parse(challenge), controlId: enrollment.controlId, extra: ['future', 1] } as OwnerChallenge & { extra: unknown };
    const { extra, ...withoutExtension } = original;
    const proof = await client.confirm(original, details);
    expect(verify('sha256', ownerChallengeBytes(original), registered.publicKey, Buffer.from(proof.signature, 'base64'))).toBe(true);
    expect(proof.challenge).toEqual(original);
    expect(verify('sha256', ownerChallengeBytes(withoutExtension), registered.publicKey, Buffer.from(proof.signature, 'base64'))).toBe(false);
    const enrollmentPrompt = '为实例「test」登记预算凭据\n持有它的程序可以直接修改这个实例的预算。凭据授权和不可逆操作仍需本人确认。';
    expect(readFileSync(review, 'utf8')).toBe([enrollmentPrompt, enrollmentPrompt, expected, ''].join('\n'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it.runIf(process.platform === 'darwin')('returns cancelled for macOS native enrollment and signing and omits unknown protocol versions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-i13-mac-reply-'));
  try {
    const mac = fileURLToPath(new URL('../../../native/macos/', import.meta.url));
    const addon = join(dir, 'owner-proof.node');
    execFileSync('xcrun', ['clang++', '-std=c++17', '-bundle', '-undefined', 'dynamic_lookup', '-fobjc-arc',
      '-I' + join(dirname(process.execPath), '../include/node'), '-I' + join(mac, 'key-agent/Sources/KeyAgentIPC/include'),
      join(mac, 'owner/owner-proof.mm'), fileURLToPath(new URL('owner-reply.mm', import.meta.url)), '-framework', 'Foundation', '-o', addon]);
    const results = execFileSync(process.execPath, ['-e', `(async () => {
      const owner = require(process.argv[1]);
      for (const call of [() => owner.enrollControl(), () => owner.enrollControl('b'.repeat(64)),
        () => owner.confirmAndSign({}, 'digest'), () => owner.enrollControl('a'.repeat(64))]) {
        try { console.log(JSON.stringify(await call())); } catch (error) {
          console.log(JSON.stringify({ code: error.code, message: error.message, version: error.version, requiredVersion: error.requiredVersion }));
        }
      }
    })()`, '--', addon, '--instance=test', '--instance-root=' + dir], { encoding: 'utf8' });
    expect(results.trim().split('\n').map(line => JSON.parse(line))).toEqual(['cancelled', 'cancelled', 'cancelled',
      { code: 'PROTOCOL_UNSUPPORTED', message: 'PROTOCOL_UNSUPPORTED' }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
