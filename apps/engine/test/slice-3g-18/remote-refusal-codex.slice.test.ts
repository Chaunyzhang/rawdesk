import { it } from 'vitest';
import { live, liveSuite } from './live.js';
import { refusalReuseCase } from './refusal-case.js';

liveSuite();
it('keeps a codex handle refused until the owner repairs it', ctx => live(ctx, nodes => refusalReuseCase(nodes, 'codex')), 30_000);
