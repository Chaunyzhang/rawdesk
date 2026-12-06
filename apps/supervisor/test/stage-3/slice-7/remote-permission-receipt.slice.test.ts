import { it } from 'vitest';
import { runRemoteApproval } from './remote-approval-fixture.js';

it('reconciles the original approval after losing its receipt', () => runRemoteApproval('lost receipt'), 20_000);
it('expires an undelivered Codex callback', () => runRemoteApproval('codex delivery expired'), 20_000);
it('settles the original Codex tool result once', () => runRemoteApproval('codex result'), 20_000);
