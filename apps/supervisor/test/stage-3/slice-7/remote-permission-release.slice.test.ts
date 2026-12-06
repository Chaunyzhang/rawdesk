import { it } from 'vitest';
import { runRemoteApproval } from './remote-approval-fixture.js';

it.each(['codex old host', 'codex stale allow'])('closes the pending vendor callback on %s', runRemoteApproval, 25_000);

it('refuses the unbound remote approval', () => runRemoteApproval('bind denied'), 20_000);
