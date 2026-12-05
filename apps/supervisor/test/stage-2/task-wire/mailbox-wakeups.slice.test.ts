import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from './mailbox-proof.js';

it.each(['wakeups', 'wait-exited', 'wait-resident', 'agy-load'])(mailboxTitle, proveMailbox, 60_000);
