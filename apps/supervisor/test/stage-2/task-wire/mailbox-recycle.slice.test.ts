import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from './mailbox-proof.js';

it.each(['claude-upgrade', 'waiting-tool'])(mailboxTitle, proveMailbox, 60_000);
