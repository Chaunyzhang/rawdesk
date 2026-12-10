import { it } from 'vitest';
import { live, liveSuite } from '../slice-3g-18/live.js';
import { refusalImmediateCase } from './refusal-case.js';

liveSuite();
it('reuses a refused claude handle on immediate rescheduling', ctx => live(ctx, nodes => refusalImmediateCase(nodes, 'claude')), 30_000);
