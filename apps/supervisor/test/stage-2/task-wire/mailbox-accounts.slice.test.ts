import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from './mailbox-proof.js';

it.each(['pricing', 'accounts', 'claude-account', 'agy-account'])(mailboxTitle, proveMailbox, 60_000);
