import { expect, it, vi } from 'vitest';
import type { WorldAddress, Receipt } from '@rawdesk/contracts/base';
import type { OwnerChallenge, SignedProof } from '@rawdesk/contracts/owner';
import type { OwnerClient, OwnerOperation } from '../../src/main/owner-control.js';
import type { OwnerChange } from '../../src/preload/owner.js';

vi.mock('electron', () => ({ contextBridge: { exposeInMainWorld: () => undefined }, ipcRenderer: { invoke: async () => undefined } }));

const { createOwnerControl, ownerOperationsBuiltIn, previewChange } = await import('../../src/main/owner-control.js');
const { decisionOperations, rulesOperations, rulesTargetId } = await import('../../src/renderer/approval/operations.js');

// The operations main.ts registers with the owner control.
const registered = { ...decisionOperations, ...rulesOperations, ...ownerOperationsBuiltIn };
const companyA: WorldAddress = { deviceId: 'mac-1', instanceId: 'prod', worldId: 'company-a' };
const companyB: WorldAddress = { ...companyA, worldId: 'company-b' };
const instance = { instanceId: 'prod', instanceRoot: '/tmp/rawdesk-test/prod' };
const rules = [{ ruleId: 'rule-1', operation: 'gh pr merge', targetBranch: 'main' }];
const rulesChange = (company: WorldAddress, commandId: string): OwnerChange =>
  ({ operation: 'approvals.setRules', commandId, company, params: { rules }, expectedVersion: 0 });
const same = (actual: string, expected: string) => expect(Buffer.from(actual, 'utf8').equals(Buffer.from(expected, 'utf8'))).toBe(true);

it('keeps the target ids of the operations that read params only, byte for byte', () => {
  const targetOf = (change: OwnerChange) => previewChange(change, registered[change.operation as keyof typeof registered]).targetId;
  const base = { commandId: 'c-1', company: companyA, expectedVersion: 4 };
  same(targetOf({ ...base, operation: 'budget.setLimit',
    params: { limit: { scope: { kind: 'node', scopeId: 'business', currency: 'USD' }, limit: 1 } } }), 'budget.limit:node:business');
  same(targetOf({ ...base, operation: 'budget.setLimit',
    params: { limit: { scope: { kind: 'accountWindow', scopeId: 'account-1', windowId: 'five_hour' }, limit: 1 } } }),
  'budget.limit:accountWindow:account-1:five_hour');
  same(targetOf({ ...base, operation: 'privacy.setGrant',
    params: { grant: { scope: 'node', worldId: companyA.worldId, scopeId: 'business', execution: { deviceId: 'mac-1', instanceId: 'prod' }, credentialRef: 'keychain:gh', granted: true } } }),
  `privacy.grant:node:${companyA.worldId}:business:mac-1:prod:keychain:gh`);
  const decision = { approvalId: 'approval-1', actionId: 'action-1', bindingDigest: 'sha256:1' };
  same(targetOf({ ...base, operation: 'approvals.approve', params: decision }), 'approval-1');
  same(targetOf({ ...base, operation: 'approvals.reject', params: { ...decision, reason: '先补测试' } }), 'approval-1');
  // An operation written against the old one-parameter form still registers and gives the same id.
  const oneParameter: OwnerOperation = { targetId: params => `legacy:${String(params.id)}` };
  same(previewChange({ ...base, operation: 'legacy.op', params: { id: 'x' } }, oneParameter).targetId, 'legacy:x');
});

function fakeEngine() {
  const sent: { method: string; target: unknown; params: Record<string, unknown> }[] = [];
  const signed: OwnerChallenge[] = [];
  let connects = 0;
  // A challenge the engine hands out instead of a fresh one, as a replay would.
  let replay: OwnerChallenge | undefined;
  const client: OwnerClient = {
    instance: { deviceId: 'mac-1', instanceId: 'prod' },
    async command(request) {
      sent.push({ method: request.method, target: request.target, params: request.params });
      const result = request.method === 'owner.challenge'
        ? replay ?? { challengeId: `challenge-${sent.length}`, controlId: 'control-1', world: request.target as WorldAddress,
          request: request.params as OwnerChallenge['request'], expiresAtMs: Date.UTC(2026, 11, 3, 12) }
        : { rules, version: 1 };
      return { commandId: request.commandId, status: 'applied', result } as Receipt<never>;
    },
    query: async () => { throw new Error('no reads here'); },
  };
  const control = createOwnerControl(instance, async () => { connects += 1; return client; }, {
    async confirmAndSign(challenge) {
      signed.push(challenge);
      return { challenge, signature: 'c2lnbmVk' } satisfies SignedProof;
    },
  }, registered);
  return { control, sent, signed, connects: () => connects, replayWith: (challenge: OwnerChallenge) => { replay = challenge; } };
}

const digestOf = async (engine: ReturnType<typeof fakeEngine>, change: OwnerChange) => {
  const shown = engine.control.prepare(change);
  if (!shown.ok) throw new Error('not previewed');
  return shown.value;
};

it('signs a rule list change for its own company only, so company A\'s approval cannot be spent in company B', async () => {
  const engine = fakeEngine();
  const changeA = rulesChange(companyA, 'rules-a');
  const changeB = rulesChange(companyB, 'rules-b');
  const shownA = await digestOf(engine, changeA);
  const shownB = await digestOf(engine, changeB);
  same(shownA.targetId, 'approvals.rules:company-a');
  same(shownB.targetId, 'approvals.rules:company-b');
  expect(shownA.digest).not.toBe(shownB.digest);
  // A malformed list change is refused before any challenge.
  expect(engine.control.prepare({ ...changeA, params: {} })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
  expect(engine.control.prepare({ ...changeA, company: { ...companyA, worldId: '' } }))
    .toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });

  // Company A: the owner signs A's list and only A's list is changed.
  expect(await engine.control.confirm(changeA, shownA.digest)).toMatchObject({ status: 'applied', commandId: 'rules-a' });
  const proofA = engine.sent[1]!.params.proof as SignedProof;
  expect(engine.sent.map(request => request.method)).toEqual(['owner.challenge', 'approvals.setRules']);
  expect(engine.sent[1]!.target).toEqual(companyA);
  expect(proofA.challenge.world).toEqual(companyA);
  same(proofA.challenge.request.targetId, rulesTargetId(companyA));
  // The engine checks the signed target id against the list of the company it writes (decision.ts checkOwner),
  // and A's signed id is not B's.
  expect(proofA.challenge.request.targetId).not.toBe(rulesTargetId(companyB));

  // B's change with the digest the owner saw for A is refused before any challenge.
  const before = engine.sent.length;
  expect(await engine.control.confirm(changeB, shownA.digest)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
  expect(engine.sent.length).toBe(before);

  // An engine that hands A's challenge back for B's change gets no signature and no command.
  engine.replayWith(proofA.challenge);
  expect(await engine.control.confirm(changeB, shownB.digest)).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
  expect(engine.signed).toHaveLength(1);
  expect(engine.sent.slice(before).map(request => request.method)).toEqual(['owner.challenge']);
  expect(engine.connects()).toBe(1);
});
