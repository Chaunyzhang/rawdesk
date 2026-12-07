import { it } from 'vitest';
import { mailboxChain } from './mailbox-chain.js';

it.runIf(process.platform === 'darwin')('keeps the native thread and its original callback on display', () =>
  mailboxChain([1,2], false), 30_000);
