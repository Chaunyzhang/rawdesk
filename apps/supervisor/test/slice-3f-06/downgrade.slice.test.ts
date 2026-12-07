import { it } from 'vitest';
import { mailboxChain } from './mailbox-chain.js';

it.runIf(process.platform === 'darwin')('keeps the native thread and its original callback on downgrade', () =>
  mailboxChain([2,1], true), 30_000);
