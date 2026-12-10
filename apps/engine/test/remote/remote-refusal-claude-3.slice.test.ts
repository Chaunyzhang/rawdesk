import { it } from 'vitest';
import { live, liveSuite } from '../slice-3g-18/live.js';
import { refusalReconnectCase } from './refusal-case.js';

liveSuite();
it('reuses a refused claude handle across executor reconnect', ctx => live(ctx, nodes => refusalReconnectCase(nodes, 'claude')), 30_000);
