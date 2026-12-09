import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, randomUUID, verify as verifySignature } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { canonicalJson } from '@rawdesk/contracts/base';
import { expect, it } from 'vitest';
// @ts-expect-error The executable build script is plain ESM.
import { buildDevOwner } from '../../../../scripts/build-owner-proof.mjs';
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../scripts/build.mjs';

it.runIf(process.platform === 'darwin')('loads the development addon only for its pinned instance and fails closed without the signer', () => {
  const keys = () => [['list-keychains', '-d', 'user'], ['default-keychain']].map(args =>
    execFileSync('/usr/bin/security', args));
  const before = keys();
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'owner proof-')));
  try {
    const id = 'dev-' + randomUUID();
    const root = join(temp, id);
    mkdirSync(root);
    const binary = buildDevOwner(temp, { instance: id, root, cdhash: '0'.repeat(40) });
    expect(execFileSync('/usr/bin/xcrun', ['lipo', '-archs', binary], { encoding: 'utf8' }).trim())
      .toBe(process.arch === 'arm64' ? 'arm64' : 'x86_64');
    const run = (instance: string, dir: string, action: string, ...args: string[]) => execFileSync(process.execPath,
      ['--input-type=commonjs', '-e', `(async () => {
        try { const addon = require(process.argv[1]); console.log(await (${action})); }
        catch (error) { console.log(error.code || error.message); }
      })()`, '--', binary, '--instance=' + instance, '--instance-root=' + dir, ...args], { encoding: 'utf8' }).trim();
    const enroll = 'addon.enrollControl()';
    expect(run('dev-other', root, enroll)).toBe('INSTANCE_MISMATCH');
    expect(run(id, root, 'typeof addon.confirmAndSign')).toBe('function');
    expect(run(id, root, enroll)).toBe('HOST_OFFLINE');
    expect(run(id, root, 'addon.enrollControl("ab".repeat(32))')).toBe('HOST_OFFLINE');
    expect(run(id, root, 'addon.enrollControl("g".repeat(64))')).toBe('INVALID_ARGUMENT');
    expect(run(id, root, 'addon.enrollControl("a".repeat(63))')).toBe('INVALID_ARGUMENT');
    expect(run(id, root, 'addon.enrollControl("a".repeat(64), "extra")')).toBe('INVALID_ARGUMENT');
    expect(run(id, root, 'addon.confirmAndSign({ request: { operationDigest: "abc" } }, "abc")')).toBe('INVALID_ARGUMENT');
    expect(run(id, root, 'addon.confirmAndSign({ request: { operationDigest: "abc" } }, "abc", "{}", undefined)'))
      .toBe('HOST_OFFLINE');
    expect(run(id, root, 'addon.confirmAndSign({ request: { operationDigest: "abc" } }, "abc", "{}", "approval binding", "extra")'))
      .toBe('INVALID_ARGUMENT');
    expect(run(id, root, enroll, '--instance=prod')).toBe('INSTANCE_MISMATCH');
    expect(run(id, root, 'addon.confirmAndSign({ request: { operationDigest: "abc" } }, "wrong", "{}")'))
      .toBe('OWNER_DIGEST_MISMATCH');
    expect(run(id, temp, enroll)).toBe('INSTANCE_MISMATCH');
    expect(run(id, '', enroll)).toBe('INSTANCE_MISMATCH');
    const prod = join(userInfo().homedir, 'Library/Application Support/RawDesk/instances/prod');
    expect(run(id, prod, enroll)).toBe('INSTANCE_MISMATCH');
    expect(run('prod', root, enroll)).toBe('INSTANCE_MISMATCH');
  } finally {
    rmSync(temp, { recursive: true, force: true });
    expect(keys()).toEqual(before);
  }
});

it.runIf(process.platform === 'darwin')('carries enrollment, approval bindings, and settings details from development XPC to the owner service', () => {
  const temp = mkdtempSync(join(tmpdir(), 'owner-wire-'));
  try {
    const pkg = resolve(import.meta.dirname, '../..');
    const native = join(pkg, 'native/macos');
    const ipc = join(native, 'key-agent/Sources/KeyAgentIPC');
    const compile = (args: string[]) => execFileSync('/usr/bin/xcrun', ['clang', '-fblocks', '-I', join(ipc, 'include'), ...args]);
    const paths = join(temp, 'paths.o'), program = join(temp, 'wire');
    compile(['-c', join(ipc, 'paths.c'), '-o', paths]);
    compile(['-fobjc-arc', '-std=c++17', '-DRD_DEV_INSTANCE="dev-wire"', '-DRD_DEV_ROOT_B64=""',
      '-DRD_DEV_CDHASH="' + '0'.repeat(40) + '"', '-I', join(native, 'owner'), join(import.meta.dirname, 'owner-proof-wire.mm'),
      join(native, 'owner/dev-owner.mm'), paths, '-lc++', '-framework', 'Foundation', '-framework', 'Security',
      '-framework', 'CoreFoundation', '-o', program]);
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const world = { instanceId: 'test', deviceId: 'D', worldId: 'C' };
    const role = { ...world, roleId: 'editor' };
    const address = { instanceId: world.instanceId, deviceId: world.deviceId };
    const binding = canonicalJson({
      actionId: 'action', execution: address,
      mailbox: { role, conversationId: 'conv', messageId: 'msg' },
      originalAction: { round: { role, occupancyGeneration: 1, sessionId: 'sess', roundId: 'round', attemptId: 'att' },
        holder: address, sourceId: 'tool', commandId: 'cmd', causeId: 'cause', settingsVersion: '1', originalRef: 'orig',
        scope: 'world', worldId: 'C' },
      scope: 'world', worldId: 'C', operation: 'merge', target: { repository: 'org/example' },
    });
    const method = 'approvals.approve';
    const details = canonicalJson({ method, target: world, expectedVersion: 1,
      params: { approvalId: 'row', actionId: 'action', bindingDigest: hash(binding) } });
    const digest = hash(details);
    const challenge = canonicalJson({ world, controlId: 'owner', challengeId: 'nonce', expiresAtMs: Number.MAX_SAFE_INTEGER,
      request: { operation: method, operationDigest: digest, targetId: 'row', targetVersion: 1 } });
    const invoke = (exe: string, input: unknown) => JSON.parse(execFileSync(exe, [],
      { input: JSON.stringify(input), encoding: 'utf8' }));
    const wire = invoke(program, { instance: world.instanceId, challenge, digest, details, binding });
    expect(wire).toEqual({ instance: 'test', version: 2, operation: 'confirm', packet: { challenge, details, binding } });
    const verifier = testFixture('confirmation-proof');
    const verify = (extra = {}) => invoke(verifier, { challenge: wire.packet.challenge, packet: wire.packet, ...extra });
    expect(verify()).toMatchObject({ signed: true, bytes: Buffer.from(challenge).toString('base64') });
    expect(verify({ presenceError: 'OWNER_CANCELLED' })).toMatchObject({ signed: false, error: 'OWNER_CANCELLED' });
    const altered = invoke(program, { instance: 'test', challenge, digest, details, binding: binding + ' ' });
    expect(verify({ packet: altered.packet })).toMatchObject({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
    const legacyBinding = canonicalJson({ actionId: 'action', operation: 'merge', target: { repository: 'org/example' } });
    const legacyDetails = canonicalJson({ method, target: world, expectedVersion: 1,
      params: { actionId: 'action', bindingDigest: hash(legacyBinding) } });
    const legacyChallenge = canonicalJson({ world, controlId: 'owner', challengeId: 'nonce', expiresAtMs: Number.MAX_SAFE_INTEGER,
      request: { operation: method, operationDigest: hash(legacyDetails), targetId: 'row', targetVersion: 1 } });
    const legacyWire = invoke(program, { instance: world.instanceId, challenge: legacyChallenge, digest: hash(legacyDetails),
      details: legacyDetails, binding: legacyBinding });
    expect(invoke(verifier, { challenge: legacyChallenge, packet: legacyWire.packet })).toMatchObject({ signed: false });

    const credentialDigest = 'ab'.repeat(32), instance = 'dev-wire';
    const enroll = invoke(program, { instance, operation: 'enroll', credentialDigest });
    expect(enroll).toEqual({ instance, version: 2, operation: 'enroll', packet: credentialDigest });
    const enrollInput = { instanceId: enroll.instance, enroll: enroll.packet };
    const { record, signed, prompt } = invoke(verifier, enrollInput);
    expect(signed).toBe(true);
    expect(prompt).toContain('为开发实例「dev-wire」登记预算凭据');
    const point = Buffer.from(record.publicKey, 'base64');
    const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
    const enrollmentBytes = 'RawDesk/desktop-budget/v1\n' + record.controlId + '\n' + credentialDigest;
    expect(verifySignature('sha256', Buffer.from(enrollmentBytes), key, Buffer.from(record.endorsement, 'base64'))).toBe(true);
    expect(invoke(verifier, { ...enrollInput, presenceError: 'OWNER_CANCELLED' })).toMatchObject({ signed: false, error: 'OWNER_CANCELLED' });
    expect(invoke(verifier, { ...enrollInput, instanceId: 'prod' })).toEqual({ signed: false, error: 'INVALID_ARGUMENT' });
    const ordinary = invoke(program, { instance, operation: 'enroll' });
    expect(ordinary.packet).toBe('');
    const ordinaryReply = invoke(verifier, { instanceId: instance, enroll: ordinary.packet });
    expect(ordinaryReply).toMatchObject({ signed: false, record: { controlId: expect.any(String), publicKey: expect.any(String) } });
    expect(ordinaryReply.record).not.toHaveProperty('endorsement');

    const scope = { kind: 'node', scopeId: '销售', currency: 'USD' };
    const settings = canonicalJson({ method: 'owner.applySettings', target: world, params: { changes: [
      { method: 'budget.setLimit', expectedVersion: 3, before: { limit: { scope, limit: 2500000 } }, params: { limit: { scope, limit: null } } },
      { method: 'approvals.setRules', expectedVersion: 0, before: { rules: [] }, params: { rules: [{ ruleId: 'r', operation: 'git.merge' }] } },
    ] } });
    const batch = canonicalJson({ ...JSON.parse(challenge), kind: 'settings', request: { operation: 'owner.applySettings',
      operationDigest: hash(settings), settingsBytes: settings, targetId: 'owner.settings:C', targetVersion: 0 } });
    const batchWire = invoke(program, { instance: world.instanceId, challenge: batch, digest: hash(settings), details: settings });
    expect(invoke(verifier, { challenge: batch, packet: batchWire.packet })).toEqual({ signed: true, bytes: Buffer.from(batch).toString('base64'),
      prompt: '保存世界「C」的设置\n节点「销售」预算上限从2.5 USD改为不限\n需要本人批准的操作从「无」改为「合并代码」' });
    const changed = invoke(program, { instance: world.instanceId, challenge: batch, digest: hash(settings), details: settings.replace('2500000', '3500000') });
    expect(invoke(verifier, { challenge: batch, packet: changed.packet })).toEqual({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
