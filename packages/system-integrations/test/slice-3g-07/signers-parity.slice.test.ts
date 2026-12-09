import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, randomBytes, verify as verifySig } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, type InstanceConfiguration } from '@rawdesk/contracts/base';
import { trustChallengeRequest } from '@rawdesk/contracts/devices';
import { desktopEnrollmentBytes, ownerChallengeBytes, ownerOperationBytes, settingsChallengeRequest } from '@rawdesk/contracts/owner';
import { expect, it } from 'vitest';
import { createSystemKeys } from '../../src/native-owner/key-agent.js';
import { ownerReply } from '../../src/native-owner/helper.js';
import { reviewOperation } from '../../src/native-owner/review.js';
import { bindOwnerClient } from '../../src/native-owner/service.js';
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../scripts/build.mjs';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const nativeDir = join(pkgRoot, 'native/owner');
const testVaultSource = join(pkgRoot, 'test/stage-3/slice-i13/test-vault.cc');

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const ecKeyFromPoint = (point: Buffer) => createPublicKey({
  format: 'jwk',
  key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') },
});

it.runIf(process.platform === 'darwin')('executes rebuilt macOS RawDeskKeyAgent and Windows/Linux review-source.h addon across the same edits, grants, cancellations, targets, and legacy shapes', async () => {
  const swiftBin = testFixture('confirmation-proof');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rd-g07-signers-')));
  try {
    // 1. Generate review-source.h via binding.gyp action and compile Windows/Linux C++ binding.cc locally.
    const gyp = JSON.parse(readFileSync(join(nativeDir, 'binding.gyp'), 'utf8')) as {
      targets: Array<{ actions?: Array<{ action_name: string; action: string[] }> }>;
    };
    const embedAction = gyp.targets[0]!.actions!.find(item => item.action_name === 'embed_owner_review')!;
    const headerPath = join(dir, 'review-source.h');
    execFileSync(process.execPath, embedAction.action.slice(1).map(a => a === '<@(_outputs)' ? headerPath : a), { cwd: nativeDir });

    const addonPath = join(dir, 'rawdesk_owner.node');
    const approvalFlag = join(dir, 'approved');
    const reviewLog = join(dir, 'review.log');
    execFileSync('/usr/bin/xcrun', [
      'clang++', '-std=c++20', '-bundle', '-undefined', 'dynamic_lookup',
      '-I' + join(dirname(process.execPath), '../include/node'), '-I' + nativeDir, '-I' + dir,
      '-DI13_APPROVAL=' + JSON.stringify(approvalFlag), '-DI13_REVIEW=' + JSON.stringify(reviewLog),
      join(nativeDir, 'binding.cc'), testVaultSource, '-o', addonPath,
    ]);
    writeFileSync(approvalFlag, '');
    writeFileSync(reviewLog, '');

    // Record candidate and embedded SHA-256 digests.
    const digests = {
      reviewTs: sha256(readFileSync(join(pkgRoot, 'src/native-owner/review.ts'))),
      settingsReviewTs: sha256(readFileSync(join(pkgRoot, 'src/native-owner/settings-review.ts'))),
      embedScript: sha256(readFileSync(join(nativeDir, 'embed-review.cjs'))),
      servicesSwift: sha256(readFileSync(join(pkgRoot, 'native/macos/key-agent/Sources/RawDeskKeyAgent/Services.swift'))),
      settingsReviewSwift: sha256(readFileSync(join(pkgRoot, 'native/macos/key-agent/Sources/RawDeskKeyAgent/SettingsReview.swift'))),
      embeddedSwift: sha256(readFileSync(join(pkgRoot, 'native/macos/key-agent/Sources/RawDeskKeyAgent/EmbeddedSettingsReview.swift'))),
      generatedHeader: sha256(readFileSync(headerPath)),
      compiledCppAddon: sha256(readFileSync(addonPath)),
      compiledMacProof: sha256(readFileSync(swiftBin)),
    };
    for (const digest of Object.values(digests)) expect(digest).toMatch(/^[0-9a-f]{64}$/);

    // 2. Enroll Windows/Linux C++ test vault and prepare macOS identity root.
    const require = createRequire(import.meta.url);
    const nativeAddon = require(addonPath);
    const keys = createSystemKeys(nativeAddon);
    const instAddr = { deviceId: 'mac-owner', instanceId: 'test' };
    const world = { ...instAddr, worldId: 'studio' };
    const config: InstanceConfiguration = { address: instAddr, kind: 'test', mode: 'world' };
    const cfgJson = canonicalJson(config);

    const cppRoot = join(dir, 'cpp', 'test');
    const macRoot = join(dir, 'mac', 'test');
    mkdirSync(cppRoot, { recursive: true });
    mkdirSync(macRoot, { recursive: true });
    writeFileSync(join(macRoot, 'local-identity.json'), JSON.stringify({ instance: instAddr }));

    const cppClient = bindOwnerClient(config, cppRoot, { invoke: async (_exe, args, input) => ownerReply(args.slice(1), input, () => keys) });
    const cppReg = await cppClient.ensureRegistration();
    const macConfirm = (payload: Record<string, unknown>) =>
      JSON.parse(execFileSync(swiftBin, [], { input: JSON.stringify(payload), encoding: 'utf8' })) as {
        signed: boolean; error?: string; prompt: string | null; signature?: string; publicKey?: string; bytes?: string;
        record?: { controlId: string; publicKey: string; endorsement?: string };
      };

    // Desktop budget credential enrollment parity across C++ enrollmentSource and macOS EmbeddedSettingsReview.swift.
    const credDigest = sha256(randomBytes(32));
    const cppEnrolled = await cppClient.enrollDesktop(credDigest);
    expect(cppEnrolled.controlId).toBe(cppReg.controlId);
    const macEnrolled = macConfirm({ enroll: credDigest, instanceId: 'dev-g07' });
    expect(macEnrolled.signed).toBe(true);
    expect(macEnrolled.prompt).toBe('为开发实例「dev-g07」登记预算凭据\n持有它的程序可以直接修改这个实例的预算。凭据授权和不可逆操作仍需本人确认。');
    const macEnrollPoint = Buffer.from(macEnrolled.record!.publicKey, 'base64');
    expect(verifySig('sha256', Buffer.from(desktopEnrollmentBytes(macEnrolled.record!.controlId, credDigest)),
      ecKeyFromPoint(macEnrollPoint), Buffer.from(macEnrolled.record!.endorsement!, 'base64'))).toBe(true);

    // 3. Shared vectors: node budget edits, per-device/resource grants, approvals, rules, pairing.
    const nodeScope = { kind: 'node', scopeId: 'news', currency: 'USD' } as const;
    const devA = { deviceId: 'device-a', instanceId: 'exec-1' };
    const devB = { deviceId: 'device-b', instanceId: 'exec-2' };
    const grantCred = { scope: 'node' as const, worldId: 'studio', scopeId: 'news', execution: devA, credentialRef: 'api-key', granted: true };
    const grantBrowser = { scope: 'node' as const, worldId: 'studio', scopeId: 'news', execution: devB, credentialRef: 'cookie-id',
      resourceKind: 'browserIdentity' as const, granted: false };
    const rule = { ruleId: 'deploy-prod', operation: 'git.merge', repository: 'org/repo', targetBranch: 'main' };
    const role = { ...world, roleId: 'editor' };
    const round = { role, occupancyGeneration: 1, sessionId: 's1', roundId: 'r1', attemptId: 'a1' };
    const approvalAction = {
      actionId: 'act-1', execution: instAddr, mailbox: { role, conversationId: 'conv', messageId: 'msg' },
      originalAction: { round, holder: instAddr, sourceId: 'tool', commandId: 'cmd', causeId: 'cause', settingsVersion: '1', originalRef: 'ref',
        scope: 'node', worldId: 'studio', scopeId: 'news' },
      scope: 'node', worldId: 'studio', scopeId: 'news', operation: 'git.merge', parameterDigest: 'param-digest',
      request: { kind: 'session', requestId: 'req-1', connectionId: 'local' },
      target: { kind: 'object', objectId: 'org/repo', version: 'main' },
      grantVersion: 1, ruleVersion: 1, expiresAtMs: Number.MAX_SAFE_INTEGER,
    };
    const bindingStr = canonicalJson(approvalAction);
    const peer = { peer: { address: devB, mode: 'executor' as const, fingerprint: 'cd'.repeat(32), allowedWorlds: [world] },
      connectionGeneration: 3 };

    const makeChallenges = (op: string, targetId: string, params: Record<string, unknown>, version: number | undefined,
      binding = '', challengePatch: Record<string, unknown> = {}) => {
      const details = ownerOperationBytes({ method: op, target: world, ...(version !== undefined && { expectedVersion: version }), params });
      const req = op === 'owner.applySettings'
        ? settingsChallengeRequest(world, details, sha256(details))
        : { operation: op, targetId, targetVersion: version!, operationDigest: sha256(details) };
      const mk = (cid: string) => canonicalJson({
        ...(op === 'owner.applySettings' && { kind: 'settings' }),
        world, controlId: cid, challengeId: 'ch-' + op, expiresAtMs: Number.MAX_SAFE_INTEGER,
        ...challengePatch, request: req,
      });
      return { details, binding, cppChallenge: mk(cppReg.controlId), macChallenge: mk('owner') };
    };

    const batchChanges = [
      { method: 'budget.setLimit', expectedVersion: 2, before: { limit: { scope: nodeScope, limit: 500_000 } },
        params: { limit: { scope: nodeScope, limit: 1_500_000 } } },
      { method: 'privacy.setGrant', expectedVersion: 0, before: { grant: { ...grantCred, granted: false } }, params: { grant: grantCred } },
      { method: 'privacy.setGrant', expectedVersion: 1, before: { grant: { ...grantBrowser, granted: true } }, params: { grant: grantBrowser } },
      { method: 'approvals.setRules', expectedVersion: 0, before: { rules: [] }, params: { rules: [rule] } },
    ];
    const acceptedCases = [
      { label: 'batch settings', ...makeChallenges('owner.applySettings', 'owner.settings:studio', { changes: batchChanges }, undefined),
        trust: false, expectedFragments: ['保存世界「studio」的设置', '节点「news」预算上限从0.5 USD改为1.5 USD',
          '设备「device-a」的实例「exec-1」使用凭据「api-key」从不允许改为允许',
          '设备「device-b」的实例「exec-2」使用浏览身份「cookie-id」从允许改为不允许'] },
      { label: 'standalone node budget edit',
        ...makeChallenges('budget.setLimit', 'budget.limit:node:news', { limit: { scope: nodeScope, limit: 2_500_000 } }, 4),
        trust: false, expectedFragments: ['世界「studio」的预算设置（实例「test」，版本 4）', '节点「news」预算上限改为2.5 USD'] },
      { label: 'standalone node cred grant (device-a)',
        ...makeChallenges('privacy.setGrant', 'privacy.grant:node:studio:news:device-a:exec-1:api-key', { grant: grantCred }, 1),
        trust: false, expectedFragments: ['privacy.setGrant', 'device-a', 'api-key', '版本 1'] },
      { label: 'standalone node browserIdentity grant (device-b)',
        ...makeChallenges('privacy.setGrant', 'privacy.browserIdentityGrant:["node","studio","news","device-b","exec-2","cookie-id"]',
          { grant: grantBrowser }, 2),
        trust: false, expectedFragments: ['privacy.setGrant', 'browserIdentity', 'device-b', 'cookie-id', '版本 2'] },
      { label: 'standalone approvals.reject',
        ...makeChallenges('approvals.reject', 'card-9',
          { approvalId: 'card-9', actionId: 'act-1', bindingDigest: sha256(bindingStr), reason: 'bad branch' }, 3, bindingStr),
        trust: false, expectedFragments: ['approvals.reject', 'card-9', 'git.merge', 'org/repo', '驳回原因 "bad branch"'] },
      { label: 'standalone approvals.setRules',
        ...makeChallenges('approvals.setRules', 'approvals.rules:studio', { rules: [rule] }, 1),
        trust: false, expectedFragments: ['approvals.setRules', 'approvals.rules:studio', 'deploy-prod'] },
      { label: 'standalone devices.pair',
        ...makeChallenges('devices.pair', 'devices.trust:["device-b","exec-2"]', { subject: peer, pairingId: 'pair-9' }, 0),
        trust: true, expectedFragments: ['devices.pair', '允许配对', 'device-b', '连接代次 3'] },
    ];

    for (const c of acceptedCases) {
      const tsPrompt = reviewOperation(cfgJson, cppReg.controlId, c.cppChallenge, c.details, sha256(c.details), c.binding, sha256(c.binding)).prompt;
      const beforeLog = readFileSync(reviewLog, 'utf8');
      const cppSigned = await cppClient.confirm(JSON.parse(c.cppChallenge), c.details, c.binding || undefined);
      const cppPromptLogged = readFileSync(reviewLog, 'utf8').slice(beforeLog.length).trimEnd();
      const macSigned = macConfirm({
        challenge: c.macChallenge, packet: { details: c.details, ...(c.binding && { binding: c.binding }) },
        ...(c.trust && { instanceRoot: macRoot }), signWithTestKey: true,
      });
      expect(macSigned.signed, c.label).toBe(true);
      expect(cppPromptLogged, c.label).toBe(tsPrompt);
      expect(macSigned.prompt, c.label).toBe(tsPrompt);
      for (const fragment of c.expectedFragments) expect(tsPrompt, c.label).toContain(fragment);

      // Verify genuine ECDSA P-256 signature over exact canonical challenge bytes on both platforms.
      const macChallengeBytes = ownerChallengeBytes(JSON.parse(c.macChallenge));
      const cppChallengeBytes = ownerChallengeBytes(JSON.parse(c.cppChallenge));
      expect(verifySig('sha256', cppChallengeBytes, ecKeyFromPoint(Buffer.from(cppReg.publicKey, 'base64')),
        Buffer.from(cppSigned.signature, 'base64'))).toBe(true);
      expect(verifySig('sha256', macChallengeBytes, ecKeyFromPoint(Buffer.from(macSigned.publicKey!, 'base64')),
        Buffer.from(macSigned.signature!, 'base64'))).toBe(true);
      // Signature rejects altered bytes.
      expect(verifySig('sha256', Buffer.from(c.macChallenge + ' '), ecKeyFromPoint(Buffer.from(macSigned.publicKey!, 'base64')),
        Buffer.from(macSigned.signature!, 'base64'))).toBe(false);

      // Cancellation across both platforms returns cancelled/zero bytes without signing.
      rmSync(approvalFlag);
      await expect(cppClient.confirm(JSON.parse(c.cppChallenge), c.details, c.binding || undefined)).rejects.toThrow('OWNER_CANCELLED');
      writeFileSync(approvalFlag, '');
      const macCancel = macConfirm({
        challenge: c.macChallenge, packet: { details: c.details, ...(c.binding && { binding: c.binding }) },
        ...(c.trust && { instanceRoot: macRoot }), presenceError: 'OWNER_CANCELLED',
      });
      expect(macCancel).toMatchObject({ signed: false, error: 'OWNER_CANCELLED' });
    }

    // 4. Target replacements and legacy shapes reject with ZERO prompt invocations on both C++ and Mac.
    const badBatch = (changes: unknown[]) => makeChallenges('owner.applySettings', 'owner.settings:studio', { changes }, undefined);
    const rejectedCases: Array<{ label: string; expectedError: string; trust?: boolean; details: string; binding: string;
      cppChallenge: string; macChallenge: string; }> = [
      { label: 'batch replaced node scopeId', expectedError: 'INVALID_ARGUMENT',
        ...badBatch([{ ...batchChanges[0], params: { limit: { scope: { ...nodeScope, scopeId: 'other' }, limit: 1 } } }]) },
      { label: 'batch legacy business budget scope', expectedError: 'INVALID_ARGUMENT',
        ...badBatch([{ ...batchChanges[0], before: { limit: { scope: { kind: 'business', scopeId: 'news', currency: 'USD' }, limit: 0 } },
          params: { limit: { scope: { kind: 'business', scopeId: 'news', currency: 'USD' }, limit: 1 } } }]) },
      { label: 'batch grant device replaced', expectedError: 'INVALID_ARGUMENT',
        ...badBatch([{ ...batchChanges[1], params: { grant: { ...grantCred, execution: devB } } }]) },
      { label: 'batch grant legacy businessId', expectedError: 'INVALID_ARGUMENT',
        ...badBatch([{ ...batchChanges[1], params: { grant: { ...grantCred, businessId: 'news' } } }]) },
      { label: 'standalone grant target replaced scopeId', expectedError: 'OWNER_DIGEST_MISMATCH',
        ...makeChallenges('privacy.setGrant', 'privacy.grant:node:studio:other:device-a:exec-1:api-key', { grant: grantCred }, 1) },
      { label: 'standalone grant legacy businessId', expectedError: 'OWNER_DIGEST_MISMATCH',
        ...makeChallenges('privacy.setGrant', 'privacy.grant:node:studio:news:device-a:exec-1:api-key',
          { grant: { ...grantCred, businessId: 'news' } }, 1) },
      { label: 'standalone grant minimal legacy shape', expectedError: 'OWNER_DIGEST_MISMATCH',
        ...makeChallenges('privacy.setGrant', 'row', { grant: { credentialRef: 'api-key', granted: false } }, 1) },
      { label: 'standalone approve targetId mismatch', expectedError: 'OWNER_DIGEST_MISMATCH',
        ...makeChallenges('approvals.approve', 'other-card',
          { approvalId: 'card-9', actionId: 'act-1', bindingDigest: sha256(bindingStr) }, 1, bindingStr) },
      { label: 'standalone approve empty actionId', expectedError: 'INVALID_ARGUMENT',
        ...(() => {
          const badBinding = canonicalJson({ ...approvalAction, actionId: '' });
          return makeChallenges('approvals.approve', 'card-9',
            { approvalId: 'card-9', actionId: '', bindingDigest: sha256(badBinding) }, 1, badBinding);
        })() },
      { label: 'standalone reject non-string actionId', expectedError: 'INVALID_ARGUMENT',
        ...(() => {
          const badBinding = canonicalJson({ ...approvalAction, actionId: 123 });
          return makeChallenges('approvals.reject', 'card-9',
            { approvalId: 'card-9', actionId: 123, bindingDigest: sha256(badBinding), reason: 'bad' }, 1, badBinding);
        })() },
      { label: 'standalone node budget NUL targetId', expectedError: 'INVALID_ARGUMENT',
        ...makeChallenges('budget.setLimit', 'budget.limit:node:a\0b',
          { limit: { scope: { kind: 'node', scopeId: 'a\0b', currency: 'USD' }, limit: 100 } }, 1) },
      { label: 'standalone approve NUL targetId', expectedError: 'INVALID_ARGUMENT',
        ...makeChallenges('approvals.approve', 'card\0-9',
          { approvalId: 'card\0-9', actionId: 'act-1', bindingDigest: sha256(bindingStr) }, 1, bindingStr) },
      { label: 'standalone approve legacy binding businessId', expectedError: 'OWNER_DIGEST_MISMATCH',
        ...(() => {
          const badBinding = canonicalJson({ ...approvalAction, businessId: 'news' });
          return makeChallenges('approvals.approve', 'card-9',
            { approvalId: 'card-9', actionId: 'act-1', bindingDigest: sha256(badBinding) }, 1, badBinding);
        })() },
      { label: 'standalone setRules missing ruleId', expectedError: 'INVALID_ARGUMENT',
        ...makeChallenges('approvals.setRules', 'approvals.rules:studio', { rules: [{ operation: 'git.merge' }] }, 1) },
      { label: 'standalone setRules wrong targetId', expectedError: 'OWNER_DIGEST_MISMATCH',
        ...makeChallenges('approvals.setRules', 'approvals.rules:other', { rules: [rule] }, 1) },
      { label: 'devices.pair missing pairingId', expectedError: 'INVALID_ARGUMENT', trust: true,
        ...makeChallenges('devices.pair', 'devices.trust:["device-b","exec-2"]', { subject: peer }, 0) },
      { label: 'devices.unpair unexpected pairingId', expectedError: 'INVALID_ARGUMENT', trust: true,
        ...makeChallenges('devices.unpair', 'devices.trust:["device-b","exec-2"]', { subject: peer, pairingId: 'p' }, 0) },
      { label: 'mixed world and device challenge', expectedError: 'INSTANCE_MISMATCH', trust: true,
        ...makeChallenges('devices.pair', 'devices.trust:["device-b","exec-2"]', { subject: peer, pairingId: 'p' }, 0, '',
          { kind: 'device', device: instAddr }) },
    ];

    const logSizeBeforeRejects = readFileSync(reviewLog).length;
    for (const r of rejectedCases) {
      expect(() => reviewOperation(cfgJson, cppReg.controlId, r.cppChallenge, r.details, sha256(r.details), r.binding, sha256(r.binding)),
        r.label).toThrow(r.expectedError);
      // Exercise compiled binding.cc directly (bypassing challenge.ts pre-check) so native C++ addon rejection is verified.
      expect(() => nativeAddon.confirm(realpathSync(cppRoot), cfgJson, cppReg.controlId, r.cppChallenge, r.details, r.binding), r.label)
        .toThrow(r.expectedError);
      const macRejected = macConfirm({
        challenge: r.macChallenge, packet: { details: r.details, ...(r.binding && { binding: r.binding }) },
        ...(r.trust && { instanceRoot: macRoot }),
      });
      expect(macRejected, r.label).toEqual({ signed: false, error: r.expectedError });
    }
    expect(readFileSync(reviewLog).length).toBe(logSizeBeforeRejects);

    // 5. v1 digest-only path on macOS confirmation-proof enforces target whitelist.
    for (const [op, targetId] of [
      ['budget.setLimit', 'budget.limit:world:studio'],
      ['budget.setLimit', 'budget.limit:node:news'],
      ['privacy.setGrant', 'privacy.grant:node:studio:news:device-a:exec-1:api-key'],
      ['privacy.setGrant', 'privacy.browserIdentityGrant:["node","studio","news","device-b","exec-2","cookie-id"]'],
      ['approvals.setRules', 'approvals.rules:studio'],
    ] as const) {
      const v1 = makeChallenges(op, targetId, {}, 3);
      const reply = macConfirm({ challenge: v1.macChallenge, shown: sha256(v1.details), signWithTestKey: true });
      expect(reply).toMatchObject({ signed: true, prompt: `确认 ${op}，目标 ${targetId}，版本 3（实例 test）` });
    }
    for (const [op, targetId, err] of [
      ['budget.setLimit', 'budget.limit:accountCredits:agent-1', 'PROTOCOL_UNSUPPORTED'],
      ['budget.setLimit', 'budget.limit:business:news', 'INVALID_ARGUMENT'],
      ['budget.setLimit', 'budget.limit:node:a\0b', 'INVALID_ARGUMENT'],
      ['budget.setLimit', 'proof-target', 'INVALID_ARGUMENT'],
      ['privacy.setGrant', 'privacy.grant:business:news:device-a:exec-1:api-key', 'INVALID_ARGUMENT'],
      ['privacy.setGrant', 'privacy.browserIdentityGrant:["business","studio","news","device-a","exec-1","api-key"]', 'INVALID_ARGUMENT'],
      ['approvals.approve', 'card\0-9', 'INVALID_ARGUMENT'],
      ['approvals.setRules', 'row', 'OWNER_DIGEST_MISMATCH'],
    ] as const) {
      const v1 = makeChallenges(op, targetId, {}, 3);
      expect(macConfirm({ challenge: v1.macChallenge, shown: sha256(v1.details) }), `${op}:${targetId}`)
        .toEqual({ signed: false, error: err });
    }
    const v1Valid = makeChallenges('budget.setLimit', 'budget.limit:world:studio', {}, 3);
    expect(macConfirm({ challenge: v1Valid.macChallenge })).toEqual({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
    const v1Mismatch = v1Valid.macChallenge.replace('"instanceId":"test"', '"instanceId":"other"');
    expect(macConfirm({ challenge: v1Mismatch, shown: 'bad' })).toEqual({ signed: false, error: 'INSTANCE_MISMATCH' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 25_000);
