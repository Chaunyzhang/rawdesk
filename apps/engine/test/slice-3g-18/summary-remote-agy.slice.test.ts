import { it } from 'vitest';
import { live } from './live.js';
import { summaryCase } from './summary-case.js';

it('hands a remote agy seat over with a summary written in its original session', () => live(nodes => summaryCase(nodes, 'agy')), 30_000);
