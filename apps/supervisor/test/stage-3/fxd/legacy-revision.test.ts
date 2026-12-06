import { it } from 'vitest';
import { checkRevisionNegotiation } from './legacy-revision.repro.js';

it('returns listing and graph revisions only to readers that advertise workspace reads', checkRevisionNegotiation);
