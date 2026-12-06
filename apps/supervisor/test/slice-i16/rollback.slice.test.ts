import { it } from 'vitest';
import { proveMailbox } from '../stage-2/task-wire/mailbox-proof.js';

it.runIf(process.platform === 'darwin')('resumes a streaming Claude session in the previous non-streaming host', async () => {
  await proveMailbox('claude-rollback');
}, 30_000);
