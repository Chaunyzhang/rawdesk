import { it } from 'vitest';
import { live, liveSuite } from '../support/live.js';
import { refusalRestartCase } from './refusal-case.js';

liveSuite();
it('reuses a refused agy handle across a world host restart', ctx => live(ctx, nodes => refusalRestartCase(nodes, 'agy')), 30_000);
