import { it } from 'vitest';
import { live, liveSuite } from './live.js';
import { refusalCase } from './refusal-case.js';

liveSuite();
it('keeps a agy handle refused until the owner repairs it', ctx => live(ctx, nodes => refusalCase(nodes, 'agy')), 30_000);
