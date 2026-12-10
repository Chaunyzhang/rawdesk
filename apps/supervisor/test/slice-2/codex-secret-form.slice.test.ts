import { it } from 'vitest';
import { proveMailbox } from '../stage-2/task-wire/mailbox-proof.js';

// Stage-2 shipped on macOS. The mailbox fixture uses the Darwin sampler and Unix-domain sockets.
const macTest = process.platform === 'darwin' ? it.concurrent : it.skip;

macTest('delivers an authorized owner form reply to the requesting Codex process', () => proveMailbox('codex-form'), 30_000);
macTest('keeps the original form retryable when its grant is revoked before encoding', () => proveMailbox('codex-form-revoked'), 30_000);
