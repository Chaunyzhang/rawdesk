import { it } from 'vitest';
import { runRemoteApproval } from './remote-approval-fixture.js';

it.runIf(process.platform === 'darwin').each(['approved', 'expired', 'rejected', 'disconnected', 'lost receipt'])(
  'settles the original remote tool invocation once: %s', runRemoteApproval, 25_000);
