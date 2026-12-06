import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { canonicalJson } from '@rawdesk/contracts/base';
import { expect, it } from 'vitest';
// @ts-expect-error The executable build script is plain ESM.
import { buildDevOwner } from '../../../../scripts/build-owner-proof.mjs';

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
    const run = (instance: string, dir: string, action: string, ...args: string[]) => execFileSync(process.execPath,
      ['--input-type=commonjs', '-e', `(async () => {
        try { const addon = require(process.argv[1]); console.log(await (${action})); }
        catch (error) { console.log(error.code || error.message); }
      })()`, '--', binary, '--instance=' + instance, '--instance-root=' + dir, ...args], { encoding: 'utf8' }).trim();
    const enroll = 'addon.enrollControl()';
    expect(run('dev-other', root, enroll)).toBe('INSTANCE_MISMATCH');
    expect(run(id, root, 'typeof addon.confirmAndSign')).toBe('function');
    expect(run(id, root, enroll)).toBe('HOST_OFFLINE');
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

it.runIf(process.platform === 'darwin')('the existing owner service accepts the development XPC packet and checks its approval binding', () => {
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
    const company = { instanceId: 'test', deviceId: 'D', companyId: 'C' };
    const binding = canonicalJson({ actionId: 'action', operation: 'merge', target: { repository: 'org/example' } });
    const method = 'approvals.approve';
    const details = canonicalJson({ method, target: company, expectedVersion: 1, params: { actionId: 'action', bindingDigest: hash(binding) } });
    const digest = hash(details);
    const challenge = canonicalJson({ company, controlId: 'owner', challengeId: 'nonce', expiresAtMs: Number.MAX_SAFE_INTEGER,
      request: { operation: method, operationDigest: digest, targetId: 'row', targetVersion: 1 } });
    const invoke = (exe: string, input: unknown) => JSON.parse(execFileSync(exe, [],
      { input: JSON.stringify(input), encoding: 'utf8' }));
    const wire = invoke(program, { instance: company.instanceId, challenge, digest, details, binding });
    expect(wire).toEqual({ instance: 'test', version: 2, operation: 'confirm', packet: { challenge, details, binding } });
    const verifier = join(pkg, 'target/test/task-s1owner/confirmation-proof');
    const verify = (extra = {}) => invoke(verifier, { challenge: wire.packet.challenge, packet: wire.packet, ...extra });
    expect(verify()).toMatchObject({ signed: true, bytes: Buffer.from(challenge).toString('base64') });
    expect(verify({ presenceError: 'OWNER_CANCELLED' })).toMatchObject({ signed: false, error: 'OWNER_CANCELLED' });
    const altered = invoke(program, { instance: 'test', challenge, digest, details, binding: binding + ' ' });
    expect(verify({ packet: altered.packet })).toMatchObject({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
