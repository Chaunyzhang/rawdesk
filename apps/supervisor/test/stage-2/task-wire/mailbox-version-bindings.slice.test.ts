import { it } from 'vitest';
import { mailboxTitle, proveMailbox } from './mailbox-proof.js';

it.each(['versions-credentials', 'versions-settings'])(mailboxTitle, proveMailbox, 0);
