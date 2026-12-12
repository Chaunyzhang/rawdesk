import { expect, it } from 'vitest';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { translateLine, type ClaudeRound, type AppliedConfig } from '../../src/events.js';

const local = { deviceId: 'device', instanceId: 'instance' };
const role = { ...local, worldId: 'world', roleId: 'ceo' };
const target = { round: { role, sessionId: 'session', occupancyGeneration: 1, roundId: 'round', attemptId: 'attempt' },
  vendorSessionId: 'claude', vendorConnectionGeneration: 1 };
const config: AppliedConfig = { cwd: '/tmp', tree: { launchId: 'launch', treeId: 'tree', treeGeneration: 1 },
  workspaceIdentity: { workspace: { ownerDeviceId: local.deviceId, rootId: 'work', relativePath: '.' }, fileId: 'f', volumeId: 'v' },
  accountRef: 'account', accountConfigVersion: '1', settingsVersion: '1', driverVersion: '0.3.316' };
const header = { protocolMajor: 1, requestId: 'report', sender: local, receiver: local, engineLaunchId: 'engine', connectionGeneration: 1 };

function translateFailure(messages: object[]) {
  const round: ClaudeRound = { live: { target, consumptionId: 'cost', pendingRequests: [] }, openRequestId: 'open',
    promptId: 'prompt', messageIds: ['mail'], accepted: true, consumed: true, model: 'model', accountRef: 'account', usage: {} };
  const reports = messages.flatMap((message, index) => translateLine(round, config,
    JSON.stringify({ session_id: 'claude', uuid: 'msg-' + index, ...message }), index + 1, 100));
  const terminal = reports.find(report => report.kind === 'driver.terminal');
  expect(getValidator('#/definitions/RoundTerminal')({ ...terminal, header })).toBe(true);
  return terminal;
}

// The two error-bearing frames from Slice-2's archived unauthenticated turn, with local IDs omitted.
const login = 'Not logged in · Please run /login';
const assistant = { type: 'assistant', parent_tool_use_id: null, error: 'authentication_failed',
  message: { model: '<synthetic>', content: [{ type: 'text', text: login }] } };
const result = { type: 'result', subtype: 'success', terminal_reason: 'api_error', is_error: true,
  api_error_status: null, result: login, modelUsage: {} };

it('classifies the synthetic assistant error on the original failed result', () => {
  expect(translateFailure([assistant, result])).toMatchObject({ state: 'failed', sourceRef: 'claude/msg-1',
    error: { code: 'ACCOUNT_LOGIN_REQUIRED', evidenceLevel: 'direct', vendorReason: login } });
});

it('classifies billing_error from the SDK and keeps unclassified error text as evidence', () => {
  expect(translateFailure([{ ...assistant, error: 'billing_error' }, result])?.error)
    .toMatchObject({ code: 'ACCOUNT_QUOTA_EXHAUSTED', quotaConfirmed: false, vendorReason: login });
  for (const text of [login, 'usage limit reached']) {
    expect(translateFailure([{ ...result, result: text }])?.error)
      .toMatchObject({ code: 'VENDOR_ERROR', vendorReason: text });
  }
});

it('distinguishes a rejected subscription window from ordinary HTTP throttling', () => {
  const throttled = { ...assistant, error: 'rate_limit', request_id: 'req' };
  const limit = { ...result, result: 'Rate limited', api_error_status: 429 };
  expect(translateFailure([throttled, limit])?.error?.code).toBe('VENDOR_ERROR');
  expect(translateFailure([{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } },
    throttled, limit])?.error).toMatchObject({ code: 'ACCOUNT_QUOTA_EXHAUSTED', quotaConfirmed: true, vendorRequestId: 'req', vendorReason: 'Rate limited' });
});

it('keeps execution error details and leaves interrupted or completed results free of a failure', () => {
  expect(translateFailure([{ type: 'result', subtype: 'error_max_budget_usd', is_error: true,
    terminal_reason: 'budget_exhausted', errors: ['Run budget exceeded'] }])?.error)
    .toMatchObject({ code: 'VENDOR_ERROR', vendorReason: 'Run budget exceeded' });
  expect(translateFailure([assistant, { ...result, terminal_reason: 'aborted_streaming' }])?.state).toBe('interrupted');
  expect(translateFailure([assistant, { ...result, is_error: false, result: 'OK', terminal_reason: 'completed' }])?.state).toBe('completed');
});
