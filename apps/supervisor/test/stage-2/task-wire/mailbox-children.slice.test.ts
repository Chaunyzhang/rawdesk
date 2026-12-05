import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from './mailbox-proof.js';

it.each(['codex-child', 'agy-child', 'claude-child'])(mailboxTitle, proveMailbox, 60_000);
