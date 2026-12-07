import { it } from 'vitest';
import { runRemoteApproval } from './remote-approval-fixture.js';

it.each(['codex approve', 'agy disconnect', 'codex disconnect'])(
  'settles the original remote tool invocation once: %s', runRemoteApproval, 25_000);
