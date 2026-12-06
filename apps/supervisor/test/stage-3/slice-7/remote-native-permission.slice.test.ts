import { it } from 'vitest';
import { runRemoteApproval } from './remote-approval-fixture.js';

it.runIf(process.platform === 'darwin').each(['codex approve', 'agy disconnect', 'agy old host'])(
  'settles the original remote tool invocation once: %s', runRemoteApproval, 25_000);
