import { it } from 'vitest';
import { live } from './live.js';
import { refusalCase } from './refusal-case.js';

it('keeps a codex handle refused until the owner repairs it', () => live(nodes => refusalCase(nodes, 'codex')), 30_000);
