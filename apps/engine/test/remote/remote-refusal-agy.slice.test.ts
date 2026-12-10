import { it } from 'vitest';
import { live, liveSuite } from '../support/live.js';
import { refusalImmediateCase } from './refusal-case.js';

liveSuite();
it('reuses a refused agy handle on immediate rescheduling', ctx => live(ctx, nodes => refusalImmediateCase(nodes, 'agy')), 30_000);
