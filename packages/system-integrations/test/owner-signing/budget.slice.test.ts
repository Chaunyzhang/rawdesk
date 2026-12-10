import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson } from '@rawdesk/contracts/base';
import { ownerOperationBytes, type OwnerChallenge } from '@rawdesk/contracts/owner';
import { expect, it } from 'vitest';
import { ownerReply } from '../../src/native-owner/helper.js';
import { createSystemKeys } from '../../src/native-owner/key-agent.js';
import { registeredControl } from '../../src/native-owner/registration.js';
import { bindOwnerClient } from '../../src/native-owner/service.js';
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../scripts/build.mjs';

it.runIf(process.platform === 'darwin')('clears one budget through the native owner port and reopens it as unlimited', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-budget-native-'));
  const prevApproval = process.env.RAWDESK_TEST_APPROVAL;
  const prevReview = process.env.RAWDESK_TEST_REVIEW;
  try {
    const approved = join(root, 'approved'), review = join(root, 'review');
    process.env.RAWDESK_TEST_APPROVAL = approved;
    process.env.RAWDESK_TEST_REVIEW = review;
    const require = createRequire(import.meta.url);
    const keys = createSystemKeys(require(testFixture('owner-test-vault')));
    const engine = createRequire(new URL('../../../../apps/engine/package.json', import.meta.url));
    const { openWorldDatabase } = engine('@rawdesk/sqlite-store/world-db');
    const { worldTransactions } = engine('@rawdesk/sqlite-store/writer');
    const { challengeRequest, issueOwnerChallenge } = engine('@rawdesk/command-runtime/owner-authorize');
    const { executeAccountingLimit } = engine('@rawdesk/command-runtime/pricing-ports');
    const { createBudgetPort } = engine('@rawdesk/command-runtime/admit-round');
    const source = { deviceId: 'mac', instanceId: 'test' };
    const world = { ...source, worldId: 'studio' };
    const caller = { source, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
    const budget = createBudgetPort();
    const scope = { kind: 'world', scopeId: world.worldId, currency: 'USD' };
    const instance = join(root, source.instanceId);
    mkdirSync(instance);
    const nativeOwner = bindOwnerClient({ address: source, kind: 'test', mode: 'world' }, instance,
      { invoke: async (_exe, args, input) => ownerReply(args.slice(1), input, () => keys) });
    writeFileSync(approved, '');
    await nativeOwner.ensureRegistration();
    const { record, publicKey } = registeredControl(instance);
    const control = { address: source, publicKey, controlId: record.controlId };
    const path = join(root, 'world.sqlite');
    const db = openWorldDatabase({ path, world });
    try {
      const writer = worldTransactions(db, world);
      async function save(limit: number | null, expectedVersion: number, cancelFirst = false) {
        const command = { protocolMajor: 1, commandId: 'limit/' + expectedVersion, method: 'budget.setLimit',
          target: world, expectedVersion, params: { limit: { scope, limit } } };
        const issued = issueOwnerChallenge(writer, { protocolMajor: 1, target: world, commandId: 'challenge/' + expectedVersion, method: 'owner.challenge',
          params: challengeRequest(command, 'budget.limit:world:studio') }, caller, control);
        expect(issued).toMatchObject({ status: 'applied', result: { request: { targetId: 'budget.limit:world:studio' } } });
        const challenge: OwnerChallenge = issued.result;
        const details = Buffer.from(ownerOperationBytes(command)).toString('utf8');
        expect(challenge.request.targetId).toBe('budget.limit:world:studio');
        if (cancelFirst) {
          rmSync(approved);
          expect(await nativeOwner.ensureRegistration()).toEqual(record);
          expect(await nativeOwner.forOperation(details).confirmAndSign(challenge, challenge.request.operationDigest)).toBe('cancelled');
          expect(JSON.parse(db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.limit'").get().value_json))
            .toEqual({ scope, limit: 1250000 });
          writeFileSync(approved, '');
        }
        const proof = await nativeOwner.confirm(challenge, details);
        return executeAccountingLimit(writer, { ...command, params: { ...command.params, proof } },
          caller, control, budget, () => ({ worldCurrency: 'USD' }));
      }
      expect(await save(1250000, 0)).toMatchObject({ result: { version: 1 } });
      expect(await save(null, 1, true)).toMatchObject({ result: { version: 2 } });
      const prompts = readFileSync(review, 'utf8');
      expect(prompts.match(/世界预算上限改为不限/g)).toHaveLength(2);
    } finally { db.close(); }
    const reopened = openWorldDatabase({ path, world });
    try {
      const saved = reopened.prepare("SELECT value_json FROM current_rows WHERE domain='budget.limit'").get();
      expect(canonicalJson(JSON.parse(saved.value_json))).toBe(canonicalJson({ scope }));
    } finally { reopened.close(); }
  } finally {
    if (prevApproval === undefined) delete process.env.RAWDESK_TEST_APPROVAL; else process.env.RAWDESK_TEST_APPROVAL = prevApproval;
    if (prevReview === undefined) delete process.env.RAWDESK_TEST_REVIEW; else process.env.RAWDESK_TEST_REVIEW = prevReview;
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
