import { it } from 'vitest';
import { runRemoteApproval } from './remote-approval-fixture.js';

it.each(['approved', 'expired', 'rejected', 'disconnected', 'lost receipt', 'bind denied'])(
  'settles the original remote tool invocation once: %s', runRemoteApproval, 25_000);
