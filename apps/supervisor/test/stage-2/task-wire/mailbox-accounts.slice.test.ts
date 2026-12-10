import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from './mailbox-proof.js';

// Stage-2 shipped on macOS. The mailbox fixture uses the Darwin sampler and Unix-domain sockets.
const macIt = process.platform === 'darwin' ? it.concurrent : it.skip;
macIt.each(['pricing', 'accounts', 'claude-account', 'agy-account'])(mailboxTitle, proveMailbox, 25_000);
