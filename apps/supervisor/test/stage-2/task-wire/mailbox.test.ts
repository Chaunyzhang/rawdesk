import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from './mailbox-proof.js';

it.each(['codex', 'agy', 'claude'])(mailboxTitle, proveMailbox, 60_000);
