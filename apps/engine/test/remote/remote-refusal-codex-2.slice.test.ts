import { it } from 'vitest';
import { live, liveSuite } from '../support/live.js';
import { refusalRepairCase } from './refusal-case.js';

liveSuite();
it('lifts the codex refusal once the owner restores the thread and resumes dispatch', ctx => live(ctx, nodes => refusalRepairCase(nodes, 'codex')), 30_000);
