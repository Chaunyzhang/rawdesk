import { it } from 'vitest';
import { live, liveSuite } from '../support/live.js';
import { refusalRetryCase } from './refusal-case.js';

liveSuite();
it('reuses a refused claude handle on the five-second retry timer', ctx => live(ctx, nodes => refusalRetryCase(nodes, 'claude')), 30_000);
