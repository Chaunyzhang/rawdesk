import { it } from 'vitest';
import { proveMailbox } from '../stage-2/task-wire/mailbox-proof.js';

it('delivers an authorized owner form reply to the requesting Codex process', () => proveMailbox('codex-form'), 30_000);
it('keeps the original form retryable when its grant is revoked before encoding', () => proveMailbox('codex-form-revoked'), 30_000);
