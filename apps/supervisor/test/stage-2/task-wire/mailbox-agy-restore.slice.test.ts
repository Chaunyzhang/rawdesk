import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from './mailbox-proof.js';

it.each(['agy-resume', 'agy-carry', 'agy-carry-settings', 'agy-carry-revoke'])(mailboxTitle, proveMailbox, 60_000);
