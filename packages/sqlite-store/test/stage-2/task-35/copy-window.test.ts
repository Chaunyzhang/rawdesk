import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { prepareBaseline, type BaselinePreparation } from '@rawdesk/sqlite-store/backup/snapshot';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { company } from '../../task-2/letter.js';

it.each([true, false])('reads the copied ticket with the optional copy observer enabled=%s', async observed => {
  const root = await mkdtemp(join(tmpdir(), 'pressure-baseline-'));
  const database = { company, path: join(root, 'source.sqlite') };
  const updateId = 'copy-window';
  const consumptionId = 'consumed-ticket';
  const ticket = JSON.stringify({ updateId, company, consumption: { consumptionId } });
  const phases: string[] = [];
  const inspected = new Error('copy inspected');
  try {
    const db = openCompanyDatabase(database);
    try {
      db.prepare("INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES ('runtime.updateTicket',?,1,?,0)")
        .run(consumptionId, ticket);
    } finally { db.close(); }
    const options: BaselinePreparation = {
      database, instanceRoot: root, engineLaunchId: 'pressure-test',
      ...(observed && { onDatabaseCopy(phase) { phases.push(phase); } }),
      write: async request => {
        phases.push(request.operation);
        return { state: request.operation === 'claim' ? 'claimed' : 'released' };
      },
      configurationFile: async () => { throw new Error('no configuration in this snapshot'); },
      pinReferences: async (_files, directory) => {
        phases.push('inspect');
        const copy = new DatabaseSync(join(directory, 'company.sqlite'), { readOnly: true });
        try {
          expect(copy.prepare("SELECT value_json FROM current_rows WHERE domain='runtime.updateTicket' AND id=?").get(consumptionId)?.value_json)
            .toBe(ticket);
        } finally { copy.close(); }
        throw inspected;
      },
      updater: { signBaseline: async () => { throw new Error('unexpected signing'); } },
    };
    await expect(prepareBaseline(options, updateId)).rejects.toBe(inspected);
    expect(phases).toEqual(observed ? ['claim', 'started', 'completed', 'inspect', 'release'] : ['claim', 'inspect', 'release']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
