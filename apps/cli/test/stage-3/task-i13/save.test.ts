import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { canonicalJson, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { LocalClient } from '@rawdesk/device-transport/local';
import { ownerChallengeBytes, type OwnerChallenge, type SettingsChange } from '@rawdesk/contracts/owner';
import { bindOwnerClient } from '@rawdesk/system-integrations/native-owner/service';
import { runOwnerCli } from '../../../src/owner.js';

const fromEngine = createRequire(new URL('../../../../engine/package.json', import.meta.url));
const { executeSettings } = fromEngine('@rawdesk/command-runtime/owner-settings');
const { issueOwnerChallenge } = fromEngine('@rawdesk/command-runtime/owner-authorize');
const { executeAccountingLimit } = fromEngine('@rawdesk/command-runtime/pricing-ports');
const { createBudgetPort } = fromEngine('@rawdesk/command-runtime/admit-round');
const { openCompanyDatabase } = fromEngine('@rawdesk/sqlite-store/company-db');
const { companyTransactions } = fromEngine('@rawdesk/sqlite-store/writer');
const address = { deviceId: '笔记本', instanceId: 'test' };
const company = { ...address, companyId: '工作室' };
const scope = { kind: 'company', scopeId: company.companyId, currency: 'USD' } as const;
const changes: SettingsChange[] = [
  { method: 'budget.setLimit', expectedVersion: 0, before: { limit: { scope, limit: null } }, params: { limit: { scope, limit: 2500000 } } },
  { method: 'approvals.setRules', expectedVersion: 0, before: { rules: [] }, params: { rules: [{ ruleId: 'merge', operation: 'git.merge',
    repository: 'studio/web', targetBranch: 'main' }] } },
  { method: 'notifications.configure', expectedVersion: 0, before: { enabled: false, sound: false }, params: { enabled: true, sound: false } },
];

async function withOwnerCli(test: (run: (args: string[]) => ReturnType<typeof runOwnerCli>, methods: string[], reviews: string[]) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'rd-i13-cli-'));
  const root = join(dir, 'test');
  const db = openCompanyDatabase({ path: ':memory:', company });
  try {
    mkdirSync(root);
    const config = { address, kind: 'test' as const, mode: 'company' as const };
    const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = keys.publicKey.export({ format: 'jwk' });
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
    const record = { publicKey: point.toString('base64'), controlId: 'control-' + createHash('sha256').update(point).digest('hex') };
    const registered = { controlId: record.controlId, address, publicKey: createPublicKey(keys.privateKey) };
    const writer = companyTransactions(db, company);
    const budget = createBudgetPort(() => undefined);
    const methods: string[] = [];
    const reviews: string[] = [];
    const owner = { source: address, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
    const client: LocalClient = { instance: address,
      query() { throw Error('Unexpected query'); }, subscribe() { throw Error('Unexpected subscription'); },
      command: async (command: WireCommandEnvelope) => {
      methods.push(command.method);
      if (command.method === 'owner.challenge') return issueOwnerChallenge(writer, command, owner, registered);
      if (command.method === 'budget.setLimit') return executeAccountingLimit(writer, command, owner, registered, budget, () => ({ companyCurrency: 'USD' }));
      if (command.method !== 'owner.applySettings') throw Error(command.method);
      return executeSettings(writer, command, owner, registered, budget, () => ({ companyCurrency: 'USD' }));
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
    const run = (args: string[]) => runOwnerCli(['owner', ...args, '--instance', 'test', '--company', company.companyId], () => {}, {
      connectLocal: async () => client, connectSupervisor: async () => { throw Error('Unexpected device command'); },
      ensureOwnerRegistration: async () => { await native.ensureRegistration(); },
      signOwnerChallenge: async (_endpoint, challenge, details) => {
        const proof = await native.confirm(challenge, details);
        expect(verify('sha256', ownerChallengeBytes(challenge), keys.publicKey, Buffer.from(proof.signature, 'base64'))).toBe(true);
        return proof;
      },
    });
    await test(run, methods, reviews);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

it('confirms each protected CLI save once, including a budget-only save, and submits notification-only changes directly', async () => {
  await withOwnerCli(async (run, methods, reviews) => {
    const invoke = (items: typeof changes, id: string) => run(['apply-settings', '--command-id', id, '--params', JSON.stringify({ changes: items })]);
    expect(await invoke(changes, 'one')).toMatchObject({ result: { versions: [1, 1, 1] } });
    expect(await invoke([{ ...changes[2]!, expectedVersion: 1, before: { enabled: true, sound: false },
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

it('clears a single company budget through owner set-limit with a signed null limit', async () => {
  await withOwnerCli(async (run, methods, reviews) => {
    const set = (limit: number | null, version: number) => run(['set-limit', '--expected-version', String(version),
      '--params', JSON.stringify({ limit: { scope, limit } })]);
    expect(await set(1000000, 0)).toMatchObject({ result: { version: 1 } });
    expect(await set(null, 1)).toMatchObject({ result: { version: 2 } });
    expect(methods).toEqual(['owner.challenge', 'budget.setLimit', 'owner.challenge', 'budget.setLimit']);
    expect(JSON.parse(reviews[1]!)).toEqual({ method: 'budget.setLimit', target: company, expectedVersion: 1,
      params: { limit: { scope, limit: null } } });
  });
});
