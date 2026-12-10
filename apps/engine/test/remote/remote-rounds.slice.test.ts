import { it } from 'vitest';
import { live, liveSuite } from '../support/live.js';
import { roundsCase } from './rounds-case.js';

liveSuite();
it('continues the first codex vendor session in later ordinary remote rounds', ctx => live(ctx, nodes => roundsCase(nodes, 'codex')), 30_000);
