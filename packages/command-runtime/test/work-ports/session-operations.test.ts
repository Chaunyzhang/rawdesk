import { expect, it } from 'vitest';
import { operations as approval } from '@rawdesk/contracts/approval/operations';
import { operations as base } from '@rawdesk/contracts/base';
import { operations as intervention } from '@rawdesk/contracts/intervention/operations';
import { operations as original } from '@rawdesk/contracts/original/operations';
import { operations as ownerOps } from '@rawdesk/contracts/owner/operations';
import { operations as roundOps } from '@rawdesk/contracts/round/operations';
import { operations as work } from '@rawdesk/contracts/work/operations';
import { accountHandlers } from '../../src/account-commands.js';
import { assignmentHandlers } from '../../src/assignment-commands.js';
import { groupHandlers } from '../../src/group-commands.js';
import { inboxHandlers } from '../../src/inbox-commands.js';
import { sessionOperations } from '../../src/work-ports.js';

const unused = () => { throw new Error('unused in catalog listing'); };

it('lists only role-callable CLI/MCP operations whose real command handlers are registered', () => {
  const catalog = { ...base, ...roundOps, ...ownerOps, ...work, ...original, ...intervention, ...approval };
  const handlers = new Map<string, unknown>([
    ...Object.entries(assignmentHandlers({ sessions: { revoke: unused }, artifacts: { registered: () => undefined }, settingsFor: unused })),
    ...Object.entries(groupHandlers({ trustedOwner: () => false, readBlindReply: unused })),
    ...Object.entries(inboxHandlers({ trustedOwner: () => false, canReadSource: () => false })),
    ...Object.entries(accountHandlers({ agentLogin: unused, handoff: unused })),
    ['approvals.request', unused],
    ['approvals.read', unused],
    ['approvals.approve', unused],
    ['approvals.reject', unused],
    ['approvals.setRules', unused],
    ['approvals.readRules', unused],
    ['budget.read', unused],
    ['budget.setLimit', unused],
    ['occupancy.interrupt', unused],
    ['privacy.setGrant', unused],
    ['privacy.listGrants', unused],
    ['workspaces.createWorktree', unused],
  ]);

  const entries = sessionOperations(catalog, method => handlers.has(method));
  const methods = entries.map(entry => entry.method).sort();
  expect(methods).toEqual([
    'approvals.read',
    'approvals.request',
    'assignments.claim',
    'assignments.delegate',
    'assignments.deliver',
    'assignments.dispatch',
    'assignments.returnForRework',
    'budget.read',
    'conversation.send',
    'occupancy.close',
    'occupancy.interrupt',
    'occupancy.pause',
    'occupancy.resume',
    'organization.spawnWorker',
    'workspaces.createWorktree',
  ]);
  for (const excluded of ['approvals.approve', 'approvals.reject', 'approvals.setRules', 'budget.setLimit', 'conversation.open', 'privacy.setGrant'] as const) {
    expect(methods).not.toContain(excluded);
  }
  expect(entries.find(entry => entry.method === 'workspaces.createWorktree')).toMatchObject({
    cli: ['workspaces', 'create-worktree'],
    mcp: 'workspaces_create_worktree',
  });
  expect(sessionOperations(catalog, () => false)).toEqual([]);
});
