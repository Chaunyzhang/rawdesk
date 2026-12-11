import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { canonicalJson, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { LocalClient } from '@rawdesk/device-transport/local';
import { credentialKey, ownerChallengeBytes, type OwnerChallenge, type SettingsChange } from '@rawdesk/contracts/owner';
import { bindOwnerClient } from '@rawdesk/system-integrations/native-owner/service';
import { runOwnerCli } from '../../src/owner.js';

const fromEngine = createRequire(new URL('../../../engine/package.json', import.meta.url));
const { executeSettings } = fromEngine('@rawdesk/command-runtime/owner-settings');
const { issueOwnerChallenge } = fromEngine('@rawdesk/command-runtime/owner-authorize');
const { executeAccountingLimit } = fromEngine('@rawdesk/command-runtime/pricing-ports');
const { createBudgetPort } = fromEngine('@rawdesk/command-runtime/admit-round');
const { openWorldDatabase } = fromEngine('@rawdesk/sqlite-store/world-db');
const { worldTransactions } = fromEngine('@rawdesk/sqlite-store/writer');
const address = { deviceId: '笔记本', instanceId: 'test' };
const world = { ...address, worldId: '工作室' };
const scope = { kind: 'world', scopeId: world.worldId, currency: 'USD' } as const;
const changes: SettingsChange[] = [
  { method: 'budget.setLimit', expectedVersion: 0, before: { limit: { scope, limit: null } }, params: { limit: { scope, limit: 2500000 } } },
  { method: 'approvals.setRules', expectedVersion: 0, before: { rules: [] }, params: { rules: [{ ruleId: 'merge', operation: 'git.merge',
    repository: 'studio/web', targetBranch: 'main' }] } },
  { method: 'notifications.configure', expectedVersion: 0, before: { enabled: true, sound: false }, params: { enabled: true, sound: true } },
];

async function withOwnerCli(test: (run: (args: string[]) => ReturnType<typeof runOwnerCli>, methods: string[], reviews: string[]) => Promise<void>,
  extra: Pick<NonNullable<Parameters<typeof runOwnerCli>[2]>, 'stdin' | 'vault'> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rd-i13-cli-'));
  const root = join(dir, 'test');
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    mkdirSync(root);
    const config = { address, kind: 'test' as const, mode: 'world' as const };
    const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = keys.publicKey.export({ format: 'jwk' });
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
    const record = { publicKey: point.toString('base64'), controlId: 'control-' + createHash('sha256').update(point).digest('hex') };
    const registered = { controlId: record.controlId, address, publicKey: createPublicKey(keys.privateKey) };
    const writer = worldTransactions(db, world);
    const budget = createBudgetPort();
    const methods: string[] = [];
    const reviews: string[] = [];
    const owner = { source: address, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
    const client: LocalClient = { instance: address,
      query() { throw Error('Unexpected query'); }, subscribe() { throw Error('Unexpected subscription'); },
      command: async (command: WireCommandEnvelope) => {
      methods.push(command.method);
      if (command.method === 'owner.challenge') return issueOwnerChallenge(writer, command, owner, registered);
      if (command.method === 'budget.setLimit') return executeAccountingLimit(writer, command, owner, registered, budget, () => ({ worldCurrency: 'USD' }));
      if (command.method !== 'owner.applySettings') throw Error(command.method);
      return executeSettings(writer, command, owner, registered, budget, () => ({ worldCurrency: 'USD' }));
    } };
    const native = bindOwnerClient(config, root, { invoke: async (_bin, args, input) => {
      expect(args[2]).toBe(canonicalJson(config));
      if (args[3] === 'enroll') return { registration: record };
      expect(args[3]).toBe('confirm');
      const packet = JSON.parse(input);
      const challenge: OwnerChallenge = JSON.parse(packet.challenge);
      if (challenge.kind === 'settings') expect(challenge.request.settingsBytes).toBe(packet.details);
      expect(createHash('sha256').update(packet.details).digest('hex')).toBe(challenge.request.operationDigest);
      reviews.push(packet.details);
      return { signature: sign('sha256', ownerChallengeBytes(challenge), keys.privateKey).toString('base64') };
    } });
    await native.ensureRegistration();
    const run = (args: string[]) => runOwnerCli(['owner', ...args, '--instance', 'test', '--world', world.worldId], () => {}, {
      connectLocal: async () => client, connectSupervisor: async () => { throw Error('Unexpected device command'); },
      ensureOwnerRegistration: async () => { await native.ensureRegistration(); },
      signOwnerChallenge: async (_endpoint, challenge, details) => {
        const proof = await native.confirm(challenge, details);
        expect(verify('sha256', ownerChallengeBytes(challenge), keys.publicKey, Buffer.from(proof.signature, 'base64'))).toBe(true);
        return proof;
      },
      ...extra,
    });
    await test(run, methods, reviews);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

it('confirms each protected CLI save once, including a budget-only save, and submits notification-only changes directly', async () => {
  await withOwnerCli(async (run, methods, reviews) => {
    const invoke = (items: typeof changes, id: string) => run(['apply-settings', '--command-id', id, '--params', JSON.stringify({ changes: items })]);
    expect(await invoke(changes, 'one')).toMatchObject({ result: { versions: [1, 1, 1] } });
    expect(await invoke([{ ...changes[2]!, expectedVersion: 1, before: { enabled: true, sound: true },
      params: { enabled: false, sound: false } }], 'two')).toMatchObject({ result: { versions: [2] } });
    expect(methods).toEqual(['owner.challenge', 'owner.applySettings', 'owner.applySettings']);
    expect(reviews).toHaveLength(1);
    await expect(invoke([changes[0]!, { ...changes[2]!, expectedVersion: -1 }], 'bad'))
      .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.changes[1]' } });
    expect(await invoke([{ ...changes[0]!, expectedVersion: 1, before: { limit: { scope, limit: 2500000 } },
      params: { limit: { scope, limit: null } } }], 'clear')).toMatchObject({ result: { versions: [2] } });
    expect(methods.slice(3)).toEqual(['owner.challenge', 'owner.applySettings']);
    expect(reviews).toHaveLength(2);
  });
});

it('clears a single world budget through owner set-limit with a signed null limit', async () => {
  await withOwnerCli(async (run, methods, reviews) => {
    const set = (limit: number | null, version: number) => run(['set-limit', '--expected-version', String(version),
      '--params', JSON.stringify({ limit: { scope, limit } })]);
    expect(await set(1000000, 0)).toMatchObject({ result: { version: 1 } });
    expect(await set(null, 1)).toMatchObject({ result: { version: 2 } });
    expect(methods).toEqual(['owner.challenge', 'budget.setLimit', 'owner.challenge', 'budget.setLimit']);
    expect(JSON.parse(reviews[1]!)).toEqual({ method: 'budget.setLimit', target: world, expectedVersion: 1,
      params: { limit: { scope, limit: null } } });
  });
});

it('keeps a credential value from standard input in the keychain, written only after the engine saved the credential', async () => {
  // Values with the stamp they were saved at: the registry row version from the receipt.
  const stored = new Map<string, string>();
  let input = 'sk-one\n';
  let broken = false;
  const vault = { read: () => undefined, remove: (key: string, stamp: number) => { if (Number(stored.get(key)?.split(':')[0]) <= stamp) stored.delete(key); },
    write(key: string, stamp: number, value: string) {
      if (broken) throw Object.assign(Error('Keychain write failed'), { code: 'EXTERNAL_UNAVAILABLE' });
      stored.set(key, stamp + ':' + value);
    } };
  await withOwnerCli(async (run, methods, reviews) => {
    const named = (valueVersion: number) => ({ credential: { worldId: world.worldId, credentialRef: 'github', valueVersion } });
    const save = (from: number, to: number, expectedVersion: number, id: string, ...flags: string[]) => run(['apply-settings',
      '--command-id', id, ...flags, '--params', JSON.stringify({ changes: [{ method: 'privacy.setCredential', expectedVersion,
        before: named(from), params: named(to) }] })]);
    const key = credentialKey(world, 'github');
    await expect(save(0, 1, 0, 'no-value')).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'secret-stdin' } });
    expect(methods).toEqual([]);
    expect(await save(0, 1, 0, 'register', '--secret-stdin')).toMatchObject({ status: 'applied', result: { versions: [1] } });
    expect([...stored]).toEqual([[key, '1:sk-one']]);
    expect(reviews.join('')).not.toContain('sk-one');
    // A save the engine refused leaves the keychain alone.
    input = 'sk-refused';
    expect(await save(0, 1, 0, 'stale', '--secret-stdin')).toMatchObject({ error: { location: 'params.changes[0].expectedVersion' } });
    expect(stored.get(key)).toBe('1:sk-one');
    input = '';
    await expect(save(1, 2, 1, 'empty', '--secret-stdin')).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'secret-stdin' } });
    input = 'sk-two\r\n';
    broken = true;
    // The save is kept; the keychain still has the old value until the owner replaces it again.
    await expect(save(1, 2, 1, 'replace', '--secret-stdin'))
      .rejects.toMatchObject({ error: { code: 'EXTERNAL_UNAVAILABLE', location: 'credential.keychain' } });
    expect(stored.get(key)).toBe('1:sk-one');
    broken = false;
    expect(await save(2, 3, 2, 'replace-again', '--secret-stdin')).toMatchObject({ status: 'applied', result: { versions: [3] } });
    expect(stored.get(key)).toBe('3:sk-two');
    await expect(save(3, 0, 3, 'remove', '--secret-stdin')).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(await save(3, 0, 3, 'remove')).toMatchObject({ result: { versions: [4] } });
    expect(stored.size).toBe(0);
    expect(methods.filter(method => method === 'owner.applySettings')).toHaveLength(5);
  }, { stdin: { async *[Symbol.asyncIterator]() { yield Buffer.from(input); } }, vault: () => vault });
});
