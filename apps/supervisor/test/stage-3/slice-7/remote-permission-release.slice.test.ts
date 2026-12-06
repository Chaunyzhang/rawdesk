import { it } from 'vitest';
import { runRemoteApproval } from './remote-approval-fixture.js';

it.each(['codex old host', 'codex stale allow', 'codex delivery expired'])('closes the pending vendor callback on %s', runRemoteApproval, 25_000);
