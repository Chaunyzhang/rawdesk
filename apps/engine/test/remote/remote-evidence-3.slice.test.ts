import { it } from 'vitest';
import { live, liveSuite } from '../slice-3g-18/live.js';
import { mismatchRefusalCase } from './evidence-case.js';

liveSuite();
it('returns the letter when agy resumes another session before the input', ctx => live(ctx, nodes => mismatchRefusalCase(nodes, 'agy')), 30_000);
