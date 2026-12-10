import { it } from 'vitest';
import { live, liveSuite } from '../slice-3g-18/live.js';
import { summaryCase } from './summary-case.js';

liveSuite();
it('hands a remote claude seat over with a summary written in its original session', ctx => live(ctx, nodes => summaryCase(nodes, 'claude')), 30_000);
