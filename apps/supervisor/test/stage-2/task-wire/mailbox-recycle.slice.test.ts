import { it } from 'vitest';
import { proveMailbox } from './mailbox-proof.js';

// Stage-2 shipped on macOS. The mailbox fixture uses the Darwin sampler and Unix-domain sockets.
const macIt = process.platform === 'darwin' ? it : it.skip;
macIt('retains a live background tool across interruption and wakes the waiting round on exit',
  () => proveMailbox('waiting-tool'), 25_000);
