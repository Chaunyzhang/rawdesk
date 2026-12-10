import { it } from 'vitest';
import { live, liveSuite } from '../support/live.js';
import { refusalReconnectCase } from './refusal-case.js';

liveSuite();
it('reuses a refused agy handle across executor reconnect', ctx => live(ctx, nodes => refusalReconnectCase(nodes, 'agy')), 30_000);
