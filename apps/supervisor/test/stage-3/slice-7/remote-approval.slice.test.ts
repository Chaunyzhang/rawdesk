import { it } from 'vitest';
import { runRemoteApproval } from './remote-approval-fixture.js';

it.each(['approved', 'expired', 'rejected', 'disconnected'])(
  'settles the original remote tool invocation once: %s', runRemoteApproval, 25_000);
