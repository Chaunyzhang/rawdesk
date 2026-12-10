import { it } from 'vitest';
import { live, liveSuite } from '../support/live.js';
import { refusalImmediateCase } from './refusal-case.js';

liveSuite();
it('reuses a refused codex handle on immediate rescheduling', ctx => live(ctx, nodes => refusalImmediateCase(nodes, 'codex')), 30_000);
