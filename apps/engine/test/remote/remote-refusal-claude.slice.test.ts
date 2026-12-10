import { it } from 'vitest';
import { live, liveSuite } from '../support/live.js';
import { refusalImmediateCase } from './refusal-case.js';

liveSuite();
it('reuses a refused claude handle on immediate rescheduling', ctx => live(ctx, nodes => refusalImmediateCase(nodes, 'claude')), 30_000);
