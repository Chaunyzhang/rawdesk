import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from './mailbox-proof.js';

it.each(['placement', 'concurrent', 'clock-race'])(mailboxTitle, proveMailbox, 60_000);
