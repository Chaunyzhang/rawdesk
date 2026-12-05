import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from './mailbox-proof.js';

it.each(['versions', 'versions-refused'])(mailboxTitle, proveMailbox, 0);
