import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, expect, it } from 'vitest';
import type * as Driver from '@rawdesk/contracts/driver';
import type * as Tree from '@rawdesk/contracts/tree';
import type { FrameHeader, LedgerBalance } from '@rawdesk/contracts/round';
import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import { getValidator as treeValidator } from '@rawdesk/contracts/tree/validate';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import { getValidator as ownerValidator } from '@rawdesk/contracts/owner/validate';
import { openRoundDigest, type InputBatch } from '@rawdesk/contracts/harness';
import { operations as roundOps } from '@rawdesk/contracts/round/operations';
import { operations as ownerOps } from '@rawdesk/contracts/owner/operations';

const manifest = fileURLToPath(new URL('./wire-peer/Cargo.toml', import.meta.url));
const targetDir = resolve(process.env.CARGO_TARGET_DIR ?? join(dirname(manifest), 'target'));
const peer = join(targetDir, 'debug', 'task6-wire-proof' + (process.platform === 'win32' ? '.exe' : ''));

beforeAll(() => {
  execFileSync('cargo', ['build', '--quiet', '--locked', '--manifest-path', manifest, '--target-dir', targetDir]);
}, 120_000);

function sendToRust(frame: unknown) {
  return spawnSync(peer, [], { input: JSON.stringify(frame), encoding: 'utf8' });
}

const engine = { deviceId: 'engine-17', instanceId: 'prod-ink' };
const execution = { deviceId: 'executor-39', instanceId: 'dev-copper' };
const header: FrameHeader = {
  protocolMajor: 1, sender: engine, receiver: execution,
  engineLaunchId: 'writer-303', connectionGeneration: 11, requestId: 'identify-11',
};
const tree = { treeId: 'proxy-31', launchId: 'tree-launch-70', treeGeneration: 7 };
const world = { ...engine, worldId: 'world-23' };
const round = {
  role: { ...world, roleId: 'role-47' }, occupancyGeneration: 3,
  sessionId: 'raw-session-89', roundId: 'round-73', attemptId: 'attempt-59',
};
const target = { round, vendorSessionId: 'vendor-session-83', vendorRoundId: 'vendor-round-71', vendorConnectionGeneration: 19 };
const workspace = { ownerDeviceId: execution.deviceId, rootId: 'root-37', relativePath: 'docs/input.md' };

function exchange<Reply extends { header: FrameHeader }>(
  request: { header: FrameHeader }, validator: typeof treeValidator, replyRef: string,
): Reply {
  expect(validator()(request)).toBe(true);
  const result = sendToRust(request);
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  const reply: Reply = JSON.parse(result.stdout);
  expect(validator('#/definitions/' + replyRef)(reply)).toBe(true);
  expect(reply.header).toEqual({ ...request.header, sender: execution, receiver: engine });
  return reply;
}

it('exchanges addressed tree and driver frames with a Rust peer and preserves original evidence', { timeout: 30_000 }, () => {
  const challenge: Tree.TreeChallenge = { kind: 'tree.challenge', header, tree, challenge: 'proxy-nonce-67' };
  const identity = exchange<Tree.TreeIdentityReport>(challenge, treeValidator, 'TreeIdentityReport');
  expect(identity).toMatchObject({
    tree, challenge: challenge.challenge,
    proxy: { pid: 3101, startedAtUnixMicros: 1789002321654321 },
    agent: { pid: 3102, startedAtUnixMicros: 1789002321654839 },
    positions: [{ stream: 'rawOutput', consumer: 'archive', contiguousThrough: 4, gaps: [{ first: 5, last: 5 }] }],
  });

  const baseOpen = {
    header: { ...header, requestId: 'open-43' }, tree, workspace,
    inputs: [{ messageId: 'msg-41', conversationId: 'conversation-41', sender: { ...world, kind: 'owner', subjectId: 'owner' },
      recipients: [round.role], workspace, body: '本轮读取这份材料。' }] as InputBatch,
    permit: {
      permitId: 'permit-149', intentId: 'intent-131', reservationId: 'reservation-107', consumptionId: 'consume-137',
      binding: {
        round, scope: 'node' as const, worldId: world.worldId, scopeId: 'node-61', execution, accountRef: 'account-113', accountConfigVersion: 'cfg-9',
        accountWindowIds: ['window-79'], model: 'model-test', driverVersion: 'driver-7', settingsVersion: 'settings-2',
        relationVersion: 5, ruleVersion: 8, grantVersion: 15,
      },
    },
  };
  const open: Driver.OpenRoundV2 = {
    kind: 'driver.openRoundV2',
    ...baseOpen,
    parameterDigest: openRoundDigest(baseOpen),
  };
  const opened = exchange<Driver.RoundOpenedV2>(open, driverValidator, 'RoundOpenedV2');
  expect(opened).toMatchObject({ target, session: { tree }, workspaceIdentity: { workspace, volumeId: 'volume-92', fileId: '18446744073709551614' } });
  expect(driverValidator()({ ...open, cwd: '/private/test' })).toBe(false);
  expect(driverValidator()({ ...open, workspace: { ...workspace, relativePath: '/private/test' } })).toBe(false);

  const answer: Driver.ApprovalAnswer = {
    kind: 'driver.approvalAnswer', header: { ...header, requestId: 'callback-wire-101' }, target,
    vendorRequestId: 'vendor-callback-103', decisionId: 'decision-97', parameterDigest: 'parameter-digest', decision: 'allow',
  };
  const answered = exchange<Driver.VendorReply>(answer, driverValidator, 'VendorReply');
  expect(answered).toMatchObject({ vendorRequestId: answer.vendorRequestId, target, outcome: 'acknowledged' });
  expect(driverValidator('#/definitions/RoundTerminal')(answered)).toBe(false);

  for (const endpoint of ['sender', 'receiver'] as const) {
    for (const field of ['deviceId', 'instanceId'] as const) {
      const request = structuredClone(answer);
      Reflect.deleteProperty(request.header[endpoint], field);
      expect(driverValidator()(request)).toBe(false);
      const rejected = sendToRust(request);
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toMatch(new RegExp('missing field.*' + field));
      const reply = structuredClone(answered);
      Reflect.deleteProperty(reply.header[endpoint], field);
      expect(driverValidator()(reply)).toBe(false);
    }
  }
  expect(sendToRust({ ...answer, header: { ...answer.header, sender: execution } }).stderr).toMatch(/InstanceMismatch/);
  expect(sendToRust({ ...answer, header: { ...answer.header, engineLaunchId: 'old' } }).stderr).toMatch(/WriteConflict/);

  const accepted: Driver.VendorAccepted = {
    kind: 'driver.accepted', header: answered.header, target, vendorRequestId: 'input-29', messageIds: ['msg-41'], evidenceRef: 'accepted-1',
  };
  const consumed: Driver.InputConsumed = { ...accepted, kind: 'driver.consumed', evidenceRef: 'consumed-2' };
  for (const [ref, sample, other] of [['VendorAccepted', accepted, consumed], ['InputConsumed', consumed, accepted]] as const) {
    const validate = driverValidator('#/definitions/' + ref);
    expect(validate(sample)).toBe(true);
    expect(validate(other)).toBe(false);
  }

  const rejected: Driver.OpenRoundRejected = {
    kind: 'driver.openRejected', header: opened.header, permitId: open.permit.permitId, attemptId: round.attemptId, dispatch: 'notSent',
    error: { code: 'ACCOUNT_LOGIN_REQUIRED', location: 'account', correlationId: open.header.requestId, retry: 'loginAgain' },
  };
  const terminal: Driver.RoundTerminal = {
    kind: 'driver.terminal', header: { ...answered.header, requestId: 'terminal-73' }, target, state: 'failed',
    sourceRef: 'vendor-result-83', error: { code: 'ACCOUNT_QUOTA_EXHAUSTED', vendorReason: 'usage limit reached', evidenceLevel: 'direct' },
  };
  const ack: Driver.ReportACK = { kind: 'driver.reportAck', header: { ...header, requestId: terminal.header.requestId }, commitSequence: 17 };
  for (const frame of [rejected, terminal, ack]) expect(driverValidator()(frame)).toBe(true);
  expect(driverValidator()({ ...rejected, dispatch: 'possiblySent' })).toBe(false);
  const { error, ...withoutError } = terminal;
  expect(driverValidator()(withoutError)).toBe(false);
  expect(driverValidator()({ ...terminal, error: { ...error, vendorReason: '' } })).toBe(false);
  expect(driverValidator()({ ...withoutError, state: 'completed' })).toBe(true);
});

it('exposes target versions to trusted controls, with usage evidence only when available', () => {
  const balance: LedgerBalance = { scope: { kind: 'node', scopeId: 'b', currency: 'USD' }, limitVersion: 2, used: 0, reserved: 0, correction: 0 };
  const budget = { node: balance, world: { ...balance, scope: { kind: 'world', scopeId: world.worldId, currency: 'USD' } }, accountWindows: [], commitSequence: 31 };
  const readBudget = roundValidator(roundOps['budget.read'].result);
  expect(readBudget(budget)).toBe(true);
  const { limitVersion, ...noVersion } = balance;
  expect(readBudget({ ...budget, node: noVersion })).toBe(false);
  expect(readBudget({ ...budget, node: { ...balance, basis: {} } })).toBe(false);
  expect(roundValidator('#/definitions/LedgerScope')({ kind: 'accountWindow', scopeId: 'acct', windowId: 'w', currency: 'USD' })).toBe(false);

  const grant = { scope: 'node' as const, worldId: world.worldId, scopeId: 'b', execution, credentialRef: 'ref', granted: false };
  const position = { snapshotId: 'grants-1', target: world, filter: { scope: 'node', worldId: world.worldId, scopeId: 'b' }, watermark: 31, connectionGeneration: 11, complete: true };
  const readGrants = ownerValidator(ownerOps['privacy.listGrants'].result);
  const grantRow = { grant, version: 4 };
  expect(readGrants({ grants: [grantRow], position })).toBe(true);
  expect(readGrants({ grants: [{ grant }], position })).toBe(false);
  expect(ownerValidator()({ protocolMajor: 1, commandId: 'read', method: 'privacy.listGrants', target: world, params: { scope: 'node', worldId: world.worldId, scopeId: 'b' } })).toBe(true);
  for (const [method, targetId, version, change] of [
    ['budget.setLimit', 'budget.limit:node:b', limitVersion, { limit: { scope: balance.scope, limit: 100 } }],
    ['privacy.setGrant', 'privacy.grant:node:' + world.worldId + ':b:executor-39:dev-copper:ref', grantRow.version, { grant }],
  ] as const) {
    const request = { operation: method, operationDigest: 'a'.repeat(64), targetId, targetVersion: version };
    const challenge = { challengeId: 'nonce', controlId: 'control', world, request, expiresAtMs: 2000 };
    const withoutExpectedVersion = {
      protocolMajor: 1, commandId: 'change-41', method, target: world, params: { ...change, proof: { challenge, signature: 'sample' } },
    };
    expect(ownerValidator()({ ...withoutExpectedVersion, expectedVersion: version })).toBe(true);
    expect(ownerValidator()(withoutExpectedVersion)).toBe(false);
  }
  for (const name of ['owner.challenge', 'budget.setLimit', 'privacy.setGrant', 'privacy.listGrants'] as const) {
    expect(ownerOps[name]).toMatchObject({ callers: ['trustedOwner'], cli: null, mcp: null });
  }
  expect(roundOps['occupancy.status'].mcp).toBe('occupancy_status');
  expect(roundOps['budget.read'].mcp).toBe('budget_read');
  expect(ownerOps['inbox.list'].mcp).toBe('inbox_list');
  expect(ownerOps['inbox.read'].mcp).toBe('inbox_read');
});
