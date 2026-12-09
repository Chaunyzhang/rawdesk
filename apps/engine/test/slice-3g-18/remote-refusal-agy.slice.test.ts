import { it } from 'vitest';
import { live } from './live.js';
import { refusalCase } from './refusal-case.js';

it('keeps a agy handle refused until the owner repairs it', () => live(nodes => refusalCase(nodes, 'agy')), 30_000);
