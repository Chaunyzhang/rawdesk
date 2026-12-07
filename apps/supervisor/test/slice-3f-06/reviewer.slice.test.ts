import { it } from 'vitest';
import { mailboxChain } from './mailbox-chain.js';

it.runIf(process.platform === 'darwin')('relinquishes a resumed writer with a different reviewer before admitting mail on the prior build', () =>
  mailboxChain([1,2], false, true), 30_000);
