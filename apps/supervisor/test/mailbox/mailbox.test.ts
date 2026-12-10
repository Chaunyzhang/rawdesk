import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from '../stage-2/task-wire/mailbox-proof.js';

// Stage-2 shipped on macOS. The mailbox fixture uses the Darwin sampler and Unix-domain sockets.
const macIt = process.platform === 'darwin' ? it : it.skip;
macIt.each(['codex', 'agy', 'claude'])(mailboxTitle, proveMailbox, 25_000);
