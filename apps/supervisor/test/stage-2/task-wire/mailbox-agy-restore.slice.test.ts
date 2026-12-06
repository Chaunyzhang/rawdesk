import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from './mailbox-proof.js';

// Stage-2 shipped on macOS. The mailbox fixture uses the Darwin sampler and Unix-domain sockets.
it.runIf(process.platform === 'darwin').each(['agy-resume', 'agy-carry', 'agy-carry-settings', 'agy-carry-revoke'])(mailboxTitle, proveMailbox, 60_000);
