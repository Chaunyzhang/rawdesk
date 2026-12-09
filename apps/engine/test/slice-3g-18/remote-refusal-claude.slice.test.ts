import { it } from 'vitest';
import { live } from './live.js';
import { refusalCase } from './refusal-case.js';

it('keeps a claude handle refused until the owner repairs it', () => live(nodes => refusalCase(nodes, 'claude')), 30_000);
