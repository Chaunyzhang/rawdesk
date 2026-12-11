import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { canonicalJson, type InstanceConfiguration } from '@rawdesk/contracts/base';
import { ownerOperationBytes, settingsChallengeRequest } from '@rawdesk/contracts/owner';
import { expect, it } from 'vitest';
import { reviewChallenge, reviewOperation, reviewShownChallenge } from '../../src/native-owner/review.js';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const nativeDir = join(pkgRoot, 'native/owner');
const swiftEmbeddedPath = join(pkgRoot, 'native/macos/key-agent/Sources/RawDeskKeyAgent/EmbeddedSettingsReview.swift');
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

const config: InstanceConfiguration = { address: { deviceId: 'mac-owner', instanceId: 'test' }, kind: 'test', mode: 'world' };
const target = { ...config.address, worldId: 'studio' };
const controlId = 'owner';
const swiftIdentity = canonicalJson({ instanceId: config.address.instanceId });
const macTrustIdentity = canonicalJson({ instanceId: config.address.instanceId, deviceId: config.address.deviceId });

type ReviewProgram = {
  reviewOperation: typeof reviewOperation;
  enrollment: (configJson: string) => { prompt: string; expiry: number };
  swift: {
    reviewChallenge: typeof reviewChallenge;
    reviewShownChallenge: typeof reviewShownChallenge;
    desktopEnrollmentPrompt: (instanceId: string) => string;
  };
  digests: { generatedHeader: string; generatedSwift: string; diskSwift: string };
};

function loadEmbeddedPrograms(): ReviewProgram {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g07-embed-'));
  try {
    const gyp = JSON.parse(readFileSync(join(nativeDir, 'binding.gyp'), 'utf8')) as {
      targets: Array<{ actions?: Array<{ action_name: string; action: string[] }> }>;
    };
    const embedAction = gyp.targets[0]?.actions?.find(item => item.action_name === 'embed_owner_review');
    expect(embedAction?.action[0]).toBe('node');
    expect(embedAction?.action[1]).toBe('embed-review.cjs');

    const headerPath = join(dir, 'review-source.h');
    const actionArgs = embedAction!.action.slice(1).map(arg => arg === '<@(_outputs)' ? headerPath : arg);
    execFileSync(process.execPath, actionArgs, { cwd: nativeDir });

    const headerText = readFileSync(headerPath, 'utf8');
    const [reviewDecl, enrollDecl] = headerText.split('static constexpr char enrollmentSource');
    const extractChunks = (section: string) => {
      const chunks = Array.from(section.matchAll(/R"RAWOWNER\(([\s\S]*?)\)RAWOWNER"/g), match => match[1]!);
      expect(chunks.length).toBeGreaterThan(0);
      expect(Math.max(...chunks.map(chunk => Buffer.byteLength(chunk)))).toBeLessThanOrEqual(4096);
      return chunks.join('');
    };

    const swiftTemp = join(dir, 'EmbeddedSettingsReview.swift');
    execFileSync(process.execPath, ['embed-review.cjs', '--swift', swiftTemp], { cwd: nativeDir });
    const generatedSwift = readFileSync(swiftTemp, 'utf8');
    const diskSwift = readFileSync(swiftEmbeddedPath, 'utf8').replace(/\r\n/g, '\n');
    expect(generatedSwift).toBe(diskSwift);

    const swiftMatch = generatedSwift.match(/let settingsReviewSource = ###"""\n([\s\S]*?)\n"""###/);
    expect(swiftMatch?.[1]).toBeTruthy();

    return {
      reviewOperation: runInNewContext(extractChunks(reviewDecl!)) as typeof reviewOperation,
      enrollment: runInNewContext(extractChunks(enrollDecl!)) as (configJson: string) => { prompt: string; expiry: number },
      swift: runInNewContext(swiftMatch![1]!) as ReviewProgram['swift'],
      digests: {
        generatedHeader: hash(headerText),
        generatedSwift: hash(generatedSwift),
        diskSwift: hash(diskSwift),
      },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it('keeps TS, Windows/Linux review-source.h, and Swift EmbeddedSettingsReview identical across budget edits, grants, and targets', () => {
  const programs = loadEmbeddedPrograms();
  expect(programs.digests.generatedSwift).toBe(programs.digests.diskSwift);

  const nodeScope = { kind: 'node', scopeId: 'news', currency: 'USD' } as const;
  const worldScope = { kind: 'world', scopeId: target.worldId, currency: 'USD' } as const;
  const windowScope = { kind: 'accountWindow', scopeId: 'agent-1', windowId: 'weekly' } as const;
  const creditsScope = { kind: 'accountCredits', scopeId: 'agent-1', currency: 'CREDIT' } as const;
  const laptopA = { deviceId: 'laptop-a', instanceId: 'worker-1' };
  const edgeB = { deviceId: 'edge-b', instanceId: 'worker-2' };
  const grantA = { scope: 'node' as const, worldId: target.worldId, scopeId: 'news', execution: laptopA, credentialRef: 'api-key', granted: true };
  const grantB = { scope: 'node' as const, worldId: target.worldId, scopeId: 'news', execution: edgeB, credentialRef: 'browser-id',
    resourceKind: 'browserIdentity' as const, granted: false };
  const rule = { ruleId: 'merge-main', operation: 'git.merge', repository: 'org/repo', targetBranch: 'main' };

  const batchChanges = [
    { method: 'budget.setLimit', expectedVersion: 2, before: { limit: { scope: nodeScope, limit: 500_000 } },
      params: { limit: { scope: nodeScope, limit: 1_500_000 } } },
    { method: 'privacy.setGrant', expectedVersion: 1, before: { grant: { ...grantA, granted: false } }, params: { grant: grantA } },
    { method: 'privacy.setGrant', expectedVersion: 3, before: { grant: { ...grantB, granted: true } }, params: { grant: grantB } },
    { method: 'approvals.setRules', expectedVersion: 0, before: { rules: [] }, params: { rules: [rule] } },
    { method: 'notifications.configure', expectedVersion: 0, before: { enabled: true, sound: false },
      params: { enabled: true, sound: true } },
    { method: 'notifications.configure', expectedVersion: 1,
      before: { enabled: true, sound: true, events: { ownerAction: true, done: true, problems: true, system: false }, mutedRoles: ['editor'] },
      params: { enabled: false, sound: true, events: { ownerAction: false, done: false, problems: false, system: false }, mutedRoles: [] } },
    ...[[0, 1], [1, 2], [2, 0]].map(([from, to], expectedVersion) => ({ method: 'privacy.setCredential', expectedVersion,
      before: { credential: { worldId: target.worldId, credentialRef: 'api-key', valueVersion: from } },
      params: { credential: { worldId: target.worldId, credentialRef: 'api-key', valueVersion: to } } })),
  ];
  const batchDetails = canonicalJson({ method: 'owner.applySettings', target, params: { changes: batchChanges } });
  const batchChallenge = canonicalJson({
    kind: 'settings', world: target, controlId, challengeId: 'batch-1', expiresAtMs: Number.MAX_SAFE_INTEGER,
    request: settingsChallengeRequest(target, batchDetails, hash(batchDetails)),
  });

  const batchExpectedPrompt = [
    '保存世界「studio」的设置',
    '节点「news」预算上限从0.5 USD改为1.5 USD',
    '节点「news」在设备「laptop-a」的实例「worker-1」使用凭据「api-key」从不允许改为允许',
    '节点「news」在设备「edge-b」的实例「worker-2」使用浏览身份「browser-id」从允许改为不允许',
    '需要本人批准的操作从「无」改为「合并代码，仓库 org/repo，分支 main」',
    '系统通知从开改为开，声音从关改为开',
    '系统通知从开改为关，声音从开改为开，通知的事从「要老板出面、做完了、出问题」改为「都不通知」，静音的岗位从「editor」改为「无」',
    '凭据「api-key」登记：值存进这台电脑的钥匙串',
    '凭据「api-key」换成新的值',
    '凭据「api-key」删除：值从这台电脑的钥匙串移除，它的授权全部关闭',
  ].join('\n');

  const role = { ...target, roleId: 'editor' };
  const round = { role, occupancyGeneration: 2, sessionId: 'sess', roundId: 'r1', attemptId: 'a1' };
  const approvalAction = {
    actionId: 'act-1', execution: config.address,
    mailbox: { role, conversationId: 'conv-1', messageId: 'msg-1' },
    originalAction: { round, holder: config.address, sourceId: 'tool', commandId: 'cmd', causeId: 'cause',
      settingsVersion: '1', originalRef: 'orig/ref', scope: 'node', worldId: target.worldId, scopeId: 'news' },
    scope: 'node', worldId: target.worldId, scopeId: 'news',
    operation: 'git.merge', target: { repository: 'org/repo', targetBranch: 'main' },
  };
  const approvalBinding = canonicalJson(approvalAction);

  const peer = { address: { deviceId: 'peer-1', instanceId: 'exec-1' }, mode: 'executor' as const,
    fingerprint: 'ab'.repeat(32), allowedWorlds: [target] };

  const accepted = [
    { label: 'batch settings (node budget + per-device cred/browser grants + rules)',
      challenge: batchChallenge, details: batchDetails, binding: '', trust: false, prompt: batchExpectedPrompt },
    { label: 'batch notifications muting UUID worker with display name and fallback UUID',
      ...(() => {
        const workerUuid = '84a3c0eb-4d55-4ae3-bd9c-ca060927e855';
        const fallbackUuid = '11111111-1111-4111-8111-111111111111';
        const d = canonicalJson({ method: 'owner.applySettings', target, params: { changes: [{
          method: 'notifications.configure', expectedVersion: 1,
          before: { enabled: true, sound: false, mutedRoles: [fallbackUuid] },
          params: { enabled: true, sound: false, mutedRoles: [workerUuid, fallbackUuid] },
        }] } });
        return {
          details: d, binding: '', trust: false,
          challenge: canonicalJson({
            kind: 'settings', world: target, controlId, challengeId: 'batch-roles', expiresAtMs: Number.MAX_SAFE_INTEGER,
            roleNames: { [workerUuid]: '临时校对' },
            request: settingsChallengeRequest(target, d, hash(d)),
          }),
          prompt: '保存世界「studio」的设置\n系统通知从开改为开，声音从关改为关，静音的岗位从「11111111-1111-4111-8111-111111111111」改为「临时校对、11111111-1111-4111-8111-111111111111」',
        };
      })() },
    { label: 'standalone world budget edit',
      ...(() => {
        const d = ownerOperationBytes({ method: 'budget.setLimit', target, expectedVersion: 1,
          params: { limit: { scope: worldScope, limit: 5_000_000 } } });
        return { details: d, binding: '', trust: false,
          challenge: canonicalJson({ world: target, controlId, challengeId: 'w1', expiresAtMs: Number.MAX_SAFE_INTEGER,
            request: { operation: 'budget.setLimit', targetId: 'budget.limit:world:studio', targetVersion: 1, operationDigest: hash(d) } }),
          prompt: '世界「studio」的预算设置（实例「test」，版本 1）\n世界预算上限改为5 USD' };
      })() },
    { label: 'standalone accountWindow budget edit',
      ...(() => {
        const d = ownerOperationBytes({ method: 'budget.setLimit', target, expectedVersion: 3,
          params: { limit: { scope: windowScope, limit: 8500 } } });
        return { details: d, binding: '', trust: false,
          challenge: canonicalJson({ world: target, controlId, challengeId: 'aw1', expiresAtMs: Number.MAX_SAFE_INTEGER,
            request: { operation: 'budget.setLimit', targetId: 'budget.limit:accountWindow:agent-1:weekly', targetVersion: 3, operationDigest: hash(d) } }),
          prompt: '世界「studio」的预算设置（实例「test」，版本 3）\nAgent「agent-1」的「weekly」额度上限改为85%' };
      })() },
    { label: 'standalone node budget clear',
      ...(() => {
        const d = ownerOperationBytes({ method: 'budget.setLimit', target, expectedVersion: 4,
          params: { limit: { scope: nodeScope, limit: null } } });
        return { details: d, binding: '', trust: false,
          challenge: canonicalJson({ world: target, controlId, challengeId: 'n1', expiresAtMs: Number.MAX_SAFE_INTEGER,
            request: { operation: 'budget.setLimit', targetId: 'budget.limit:node:news', targetVersion: 4, operationDigest: hash(d) } }),
          prompt: '世界「studio」的预算设置（实例「test」，版本 4）\n节点「news」预算上限改为不限' };
      })() },
    { label: 'standalone accountCredits toggle',
      ...(() => {
        const d = ownerOperationBytes({ method: 'budget.setLimit', target, expectedVersion: 2,
          params: { limit: { scope: creditsScope, limit: 2_500_000, creditsEnabled: true } } });
        return { details: d, binding: '', trust: false,
          challenge: canonicalJson({ world: target, controlId, challengeId: 'n2', expiresAtMs: Number.MAX_SAFE_INTEGER,
            request: { operation: 'budget.setLimit', targetId: 'budget.limit:accountCredits:agent-1', targetVersion: 2, operationDigest: hash(d) } }),
          prompt: '世界「studio」的预算设置（实例「test」，版本 2）\nAgent「agent-1」的点数预算上限改为2.5 CREDIT\n允许动用 credits：开启' };
      })() },
    { label: 'standalone node credential grant',
      ...(() => {
        const d = ownerOperationBytes({ method: 'privacy.setGrant', target, expectedVersion: 1, params: { grant: grantA } });
        return { details: d, binding: '', trust: false,
          challenge: canonicalJson({ world: target, controlId, challengeId: 'g1', expiresAtMs: Number.MAX_SAFE_INTEGER,
            request: { operation: 'privacy.setGrant', targetId: 'privacy.grant:node:studio:news:laptop-a:worker-1:api-key',
              targetVersion: 1, operationDigest: hash(d) } }),
          prompt: ['privacy.setGrant', canonicalJson(target),
            '目标 "privacy.grant:node:studio:news:laptop-a:worker-1:api-key"', '版本 1',
            canonicalJson({ grant: grantA })].join('\n') };
      })() },
    { label: 'standalone node browserIdentity grant',
      ...(() => {
        const d = ownerOperationBytes({ method: 'privacy.setGrant', target, expectedVersion: 3, params: { grant: grantB } });
        return { details: d, binding: '', trust: false,
          challenge: canonicalJson({ world: target, controlId, challengeId: 'g2', expiresAtMs: Number.MAX_SAFE_INTEGER,
            request: { operation: 'privacy.setGrant',
              targetId: 'privacy.browserIdentityGrant:["node","studio","news","edge-b","worker-2","browser-id"]',
              targetVersion: 3, operationDigest: hash(d) } }),
          prompt: ['privacy.setGrant', canonicalJson(target),
            '目标 "privacy.browserIdentityGrant:[\\"node\\",\\"studio\\",\\"news\\",\\"edge-b\\",\\"worker-2\\",\\"browser-id\\"]"', '版本 3',
            canonicalJson({ grant: grantB })].join('\n') };
      })() },
    { label: 'standalone approvals.reject',
      ...(() => {
        const d = ownerOperationBytes({ method: 'approvals.reject', target, expectedVersion: 2,
          params: { approvalId: 'card-1', actionId: 'act-1', bindingDigest: hash(approvalBinding), reason: 'wrong branch' } });
        return { details: d, binding: approvalBinding, trust: false,
          challenge: canonicalJson({ world: target, controlId, challengeId: 'a1', expiresAtMs: Number.MAX_SAFE_INTEGER,
            request: { operation: 'approvals.reject', targetId: 'card-1', targetVersion: 2, operationDigest: hash(d) } }),
          prompt: ['approvals.reject', canonicalJson(target), '目标 "card-1"', '版本 2',
            '"git.merge"', canonicalJson(approvalAction.target), '驳回原因 "wrong branch"'].join('\n') };
      })() },
    { label: 'standalone approvals.setRules',
      ...(() => {
        const d = ownerOperationBytes({ method: 'approvals.setRules', target, expectedVersion: 5, params: { rules: [rule] } });
        return { details: d, binding: '', trust: false,
          challenge: canonicalJson({ world: target, controlId, challengeId: 'r1', expiresAtMs: Number.MAX_SAFE_INTEGER,
            request: { operation: 'approvals.setRules', targetId: 'approvals.rules:studio', targetVersion: 5, operationDigest: hash(d) } }),
          prompt: ['approvals.setRules', canonicalJson(target), '目标 "approvals.rules:studio"', '版本 5',
            canonicalJson({ rules: [rule] })].join('\n') };
      })() },
    { label: 'standalone devices.pair',
      ...(() => {
        const d = ownerOperationBytes({ method: 'devices.pair', target, expectedVersion: 0,
          params: { subject: { peer, connectionGeneration: 4 }, pairingId: 'pair-1' } });
        return { details: d, binding: '', trust: true,
          challenge: canonicalJson({ world: target, controlId, challengeId: 'p1', expiresAtMs: Number.MAX_SAFE_INTEGER,
            request: { operation: 'devices.pair', targetId: 'devices.trust:["peer-1","exec-1"]', targetVersion: 0, operationDigest: hash(d) } }),
          prompt: ['devices.pair', canonicalJson(target), '目标 "devices.trust:[\\"peer-1\\",\\"exec-1\\"]"', '版本 0',
            '允许配对', canonicalJson(peer.address), 'SHA-256 ' + peer.fingerprint, 'executor',
            '获准服务的世界 ' + canonicalJson(peer.allowedWorlds), '连接代次 4'].join('\n') };
      })() },
  ];

  const cfgStr = canonicalJson(config);
  for (const c of accepted) {
    const dHash = hash(c.details), bHash = hash(c.binding);
    const idJson = c.trust ? macTrustIdentity : swiftIdentity;
    expect(reviewOperation(cfgStr, controlId, c.challenge, c.details, dHash, c.binding, bHash).prompt, c.label).toBe(c.prompt);
    expect(programs.reviewOperation(cfgStr, controlId, c.challenge, c.details, dHash, c.binding, bHash).prompt, c.label).toBe(c.prompt);
    expect(programs.swift.reviewChallenge(idJson, controlId, c.challenge, c.details, dHash, c.binding, bHash).prompt, c.label).toBe(c.prompt);
  }

  const single = (op: string, targetId: string, params: Record<string, unknown>, customBinding = '', challengePatch: Record<string, unknown> = {}) => {
    const d = ownerOperationBytes({ method: op, target, expectedVersion: 1, params });
    const ch = canonicalJson({ world: target, controlId, challengeId: 'bad', expiresAtMs: Number.MAX_SAFE_INTEGER,
      ...challengePatch,
      request: { operation: op, targetId, targetVersion: 1, operationDigest: hash(d) } });
    return { ch, d, binding: customBinding };
  };
  const batchBad = (changes: unknown[]) => {
    const d = canonicalJson({ method: 'owner.applySettings', target, params: { changes } });
    const ch = canonicalJson({ kind: 'settings', world: target, controlId, challengeId: 'bad-b', expiresAtMs: Number.MAX_SAFE_INTEGER,
      request: settingsChallengeRequest(target, d, hash(d)) });
    return { ch, d, binding: '' };
  };

  const rejected: Array<{ label: string; error: string; ch: string; d: string; binding: string; trust?: boolean }> = [
    { label: 'batch replaced node scopeId', error: 'INVALID_ARGUMENT',
      ...batchBad([{ ...batchChanges[0], params: { limit: { scope: { ...nodeScope, scopeId: 'other' }, limit: 1 } } }]) },
    { label: 'batch grant device replaced', error: 'INVALID_ARGUMENT',
      ...batchBad([{ ...batchChanges[1], params: { grant: { ...grantA, execution: edgeB } } }]) },
    // What the owner reads must be a real step: registering from nothing, the next value, or removing one that has a value.
    { label: 'batch credential skips a value version', error: 'INVALID_ARGUMENT',
      ...batchBad([{ ...batchChanges[7], params: { credential: { worldId: target.worldId, credentialRef: 'api-key', valueVersion: 3 } } }]) },
    { label: 'batch credential renamed between before and params', error: 'INVALID_ARGUMENT',
      ...batchBad([{ ...batchChanges[7], params: { credential: { worldId: target.worldId, credentialRef: 'other', valueVersion: 2 } } }]) },
    { label: 'batch credential removed twice', error: 'INVALID_ARGUMENT',
      ...batchBad([{ ...batchChanges[6], params: { credential: { worldId: target.worldId, credentialRef: 'api-key', valueVersion: 0 } },
        before: { credential: { worldId: target.worldId, credentialRef: 'api-key', valueVersion: 0 } } }]) },
    { label: 'standalone grant target replaced scopeId', error: 'OWNER_DIGEST_MISMATCH',
      ...single('privacy.setGrant', 'privacy.grant:node:studio:other:laptop-a:worker-1:api-key', { grant: grantA }) },
    { label: 'standalone grant target replaced deviceId', error: 'OWNER_DIGEST_MISMATCH',
      ...single('privacy.setGrant', 'privacy.grant:node:studio:news:edge-b:worker-1:api-key', { grant: grantA }) },
    { label: 'standalone grant target replaced resourceKind', error: 'OWNER_DIGEST_MISMATCH',
      ...single('privacy.setGrant', 'privacy.browserIdentityGrant:["node","studio","news","laptop-a","worker-1","api-key"]',
        { grant: grantA }) },
    { label: 'standalone approve replaced targetId', error: 'OWNER_DIGEST_MISMATCH',
      ...single('approvals.approve', 'other-card',
        { approvalId: 'card-1', actionId: 'act-1', bindingDigest: hash(approvalBinding) }, approvalBinding) },
    { label: 'standalone approve empty actionId', error: 'INVALID_ARGUMENT',
      ...(() => {
        const b = canonicalJson({ ...approvalAction, actionId: '' });
        return single('approvals.approve', 'card-1', { approvalId: 'card-1', actionId: '', bindingDigest: hash(b) }, b);
      })() },
    { label: 'standalone reject non-string actionId', error: 'INVALID_ARGUMENT',
      ...(() => {
        const b = canonicalJson({ ...approvalAction, actionId: 123 });
        return single('approvals.reject', 'card-1',
          { approvalId: 'card-1', actionId: 123, bindingDigest: hash(b), reason: 'wrong branch' }, b);
      })() },
    { label: 'standalone node budget NUL targetId', error: 'INVALID_ARGUMENT',
      ...single('budget.setLimit', 'budget.limit:node:a\0b',
        { limit: { scope: { kind: 'node', scopeId: 'a\0b', currency: 'USD' }, limit: 100 } }) },
    { label: 'standalone approve NUL targetId', error: 'INVALID_ARGUMENT',
      ...single('approvals.approve', 'card\0-1',
        { approvalId: 'card\0-1', actionId: 'act-1', bindingDigest: hash(approvalBinding) }, approvalBinding) },
    { label: 'standalone setRules missing ruleId', error: 'INVALID_ARGUMENT',
      ...single('approvals.setRules', 'approvals.rules:studio', { rules: [{ operation: 'git.merge' }] }) },
    { label: 'standalone setRules targetId mismatch', error: 'OWNER_DIGEST_MISMATCH',
      ...single('approvals.setRules', 'approvals.rules:other', { rules: [rule] }) },
    { label: 'devices.pair missing pairingId', error: 'INVALID_ARGUMENT', trust: true,
      ...single('devices.pair', 'devices.trust:["peer-1","exec-1"]', { subject: { peer, connectionGeneration: 4 } }) },
    { label: 'devices.unpair unexpected pairingId', error: 'INVALID_ARGUMENT', trust: true,
      ...single('devices.unpair', 'devices.trust:["peer-1","exec-1"]', { subject: { peer, connectionGeneration: 4 }, pairingId: 'p' }) },
    { label: 'mixed world and device challenge', error: 'INSTANCE_MISMATCH', trust: true,
      ...single('devices.pair', 'devices.trust:["peer-1","exec-1"]',
        { subject: { peer, connectionGeneration: 4 }, pairingId: 'p' }, '', { kind: 'device', device: config.address }) },
    { label: 'batch notifications params.events without before.events', error: 'INVALID_ARGUMENT',
      ...batchBad([{ method: 'notifications.configure', expectedVersion: 0, before: { enabled: true, sound: false },
        params: { enabled: true, sound: true, events: { ownerAction: true, done: true, problems: true, system: false } } }]) },
    { label: 'batch notifications params.mutedRoles without before.mutedRoles', error: 'INVALID_ARGUMENT',
      ...batchBad([{ method: 'notifications.configure', expectedVersion: 0, before: { enabled: true, sound: false },
        params: { enabled: true, sound: true, mutedRoles: ['editor'] } }]) },
    { label: 'batch notifications invalid before.events when params omits events', error: 'INVALID_ARGUMENT',
      ...batchBad([{ method: 'notifications.configure', expectedVersion: 0, before: { enabled: true, sound: false, events: { ownerAction: true } },
        params: { enabled: true, sound: false } }]) },
    { label: 'standalone challenge with roleNames', error: 'INVALID_ARGUMENT',
      ...single('budget.setLimit', 'budget.limit:world:studio',
        { limit: { scope: worldScope, limit: 100 } }, '', { roleNames: { editor: '编辑' } }) },
    { label: 'batch challenge with empty roleNames entry', error: 'INVALID_ARGUMENT',
      ...(() => {
        const b = batchBad([batchChanges[4]]);
        return { ...b, ch: canonicalJson({ ...JSON.parse(b.ch), roleNames: { editor: '' } }) };
      })() },
  ];

  for (const r of rejected) {
    const dHash = hash(r.d), bHash = hash(r.binding);
    const idJson = r.trust ? macTrustIdentity : swiftIdentity;
    expect(() => reviewOperation(cfgStr, controlId, r.ch, r.d, dHash, r.binding, bHash), r.label).toThrow(r.error);
    expect(() => programs.reviewOperation(cfgStr, controlId, r.ch, r.d, dHash, r.binding, bHash), r.label).toThrow(r.error);
    expect(() => programs.swift.reviewChallenge(idJson, controlId, r.ch, r.d, dHash, r.binding, bHash), r.label).toThrow(r.error);
  }

  // V1 digest-only path (shared between reviewShownChallenge in TS and EmbeddedSettingsReview.swift).
  for (const [op, targetId, expectedPrompt] of [
    ['budget.setLimit', 'budget.limit:world:studio', '确认 budget.setLimit，目标 budget.limit:world:studio，版本 1（实例 test）'],
    ['budget.setLimit', 'budget.limit:node:news', '确认 budget.setLimit，目标 budget.limit:node:news，版本 1（实例 test）'],
    ['budget.setLimit', 'budget.limit:accountWindow:agent-1:weekly',
      '确认 budget.setLimit，目标 budget.limit:accountWindow:agent-1:weekly，版本 1（实例 test）'],
    ['privacy.setGrant', 'privacy.grant:node:studio:news:laptop-a:worker-1:api-key',
      '确认 privacy.setGrant，目标 privacy.grant:node:studio:news:laptop-a:worker-1:api-key，版本 1（实例 test）'],
    ['privacy.setGrant', 'privacy.browserIdentityGrant:["node","studio","news","edge-b","worker-2","browser-id"]',
      '确认 privacy.setGrant，目标 privacy.browserIdentityGrant:["node","studio","news","edge-b","worker-2","browser-id"]，版本 1（实例 test）'],
    ['approvals.setRules', 'approvals.rules:studio', '确认 approvals.setRules，目标 approvals.rules:studio，版本 1（实例 test）'],
  ] as const) {
    const { ch, d } = single(op, targetId, {});
    expect(reviewShownChallenge(swiftIdentity, controlId, ch, hash(d)).prompt).toBe(expectedPrompt);
    expect(programs.swift.reviewShownChallenge(swiftIdentity, controlId, ch, hash(d)).prompt).toBe(expectedPrompt);
  }

  for (const [op, targetId, err] of [
    ['budget.setLimit', 'budget.limit:accountCredits:agent-1', 'PROTOCOL_UNSUPPORTED'],
    ['budget.setLimit', 'budget.limit:node:a\0b', 'INVALID_ARGUMENT'],
    ['budget.setLimit', 'proof-target', 'INVALID_ARGUMENT'],
    ['budget.setLimit', 'budget.limit:world:other', 'OWNER_DIGEST_MISMATCH'],
    ['privacy.setGrant', 'privacy.grant:world:other:laptop-a:worker-1:api-key', 'OWNER_DIGEST_MISMATCH'],
    ['approvals.approve', 'card\0-1', 'INVALID_ARGUMENT'],
    ['approvals.setRules', 'row', 'OWNER_DIGEST_MISMATCH'],
  ] as const) {
    const { ch, d } = single(op, targetId, {});
    expect(() => reviewShownChallenge(swiftIdentity, controlId, ch, hash(d)), `${op}:${targetId}`).toThrow(err);
    expect(() => programs.swift.reviewShownChallenge(swiftIdentity, controlId, ch, hash(d)), `${op}:${targetId}`).toThrow(err);
  }

  for (const instanceId of ['test', 'dev-proof', 'dev-84a3c0eb-4d55-4ae3-bd9c-ca060927e855']) {
    const cfg = canonicalJson({ ...config, address: { ...config.address, instanceId } });
    expect(programs.enrollment(cfg).prompt).toBe(programs.swift.desktopEnrollmentPrompt(instanceId));
  }
  expect(programs.enrollment(canonicalJson({ ...config, address: { ...config.address, instanceId: 'test' } })).prompt)
    .toContain('为实例「test」登记预算凭据');
  expect(programs.swift.desktopEnrollmentPrompt('dev-proof')).toContain('为开发实例「dev-proof」登记预算凭据');
});
