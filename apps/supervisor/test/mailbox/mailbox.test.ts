import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from '../stage-2/task-wire/mailbox-proof.js';

// Stage-2 shipped on macOS. The mailbox fixture uses the Darwin sampler and Unix-domain sockets.
it.runIf(process.platform === 'darwin').each(['codex', 'agy', 'claude'])(mailboxTitle, proveMailbox, 60_000);
