import { it } from 'vitest';
import { proveMailbox } from '../../stage-2/task-wire/mailbox-proof.js';

// This existing native fixture supplies Darwin process identity and a disposable stream-json CLI.
it.runIf(process.platform === 'darwin')('measures company creation and 20 resident idle opens', () => proveMailbox('delivery-timing'), 30_000);
