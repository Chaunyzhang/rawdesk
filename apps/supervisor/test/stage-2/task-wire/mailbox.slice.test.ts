import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from './mailbox-proof.js';

// Stage-2 shipped on macOS. The mailbox fixture uses the Darwin sampler and Unix-domain sockets.
const macIt = process.platform === 'darwin' ? it : it.skip;
macIt.concurrent.each(['placement', 'concurrent'])(mailboxTitle, proveMailbox, 25_000);
macIt(mailboxTitle.replace('%s', 'clock-race'), () => proveMailbox('clock-race'), 25_000);
