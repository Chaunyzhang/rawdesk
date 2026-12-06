import { it } from 'vitest';
import { runRemoteApproval } from './remote-approval-fixture.js';

it.each(['pr recover', 'pr revoked'])('checks the original remote PR after a lost PUT reply: %s', runRemoteApproval, 25_000);
