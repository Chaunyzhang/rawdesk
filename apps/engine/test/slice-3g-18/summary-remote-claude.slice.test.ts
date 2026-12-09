import { it } from 'vitest';
import { live } from './live.js';
import { summaryCase } from './summary-case.js';

it('hands a remote claude seat over with a summary written in its original session', () => live(nodes => summaryCase(nodes, 'claude')), 30_000);
