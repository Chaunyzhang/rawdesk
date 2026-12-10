import { it } from 'vitest';
import { live, liveSuite } from '../slice-3g-18/live.js';
import { refusalRestartCase } from './refusal-case.js';

liveSuite();
it('reuses a refused claude handle across a world host restart', ctx => live(ctx, nodes => refusalRestartCase(nodes, 'claude')), 30_000);
