import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { baselinePaths } from '@rawdesk/command-runtime/update-ports';
import { prepareBaseline, type BaselinePreparation } from '../../../src/backup/snapshot.js';
import { openCompanyDatabase } from '../../../src/company-db.js';
import { company } from '../../task-2/letter.js';

const { replaceCandidate } = vi.hoisted(() => ({ replaceCandidate: vi.fn() }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, async rename(from: string, to: string) {
    if (basename(from) === 'candidate') await replaceCandidate(from, to);
    await fs.rename(from, to);
  } };
});

it.each(['same company', 'another company', 'missing directory'])('handles Windows EPERM with %s', async residual => {
  const root = await mkdtemp(join(tmpdir(), 'rd-2t-baseline-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const updateId = 'interrupted-baseline';
  const database: BaselinePreparation['database'] = { company, path: join(root, 'source.sqlite'), testSkipFullfsync: true };
  const old = join(root, baselinePaths(updateId).database);
  const marker = join(dirname(old), 'old-candidate');
  const eperm = Object.assign(new Error('Windows rename denied'), { code: 'EPERM' });
  const reachedSigner = new Error('Reached signing with the new candidate');
  const signBaseline = vi.fn(async () => {
    await expect(lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    throw reachedSigner;
  });
  try {
    const db = openCompanyDatabase(database);
    try {
      db.prepare("INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES ('runtime.updateTicket',?,1,?,0)")
        .run('ticket', JSON.stringify({ updateId, company, consumption: { consumptionId: 'ticket' } }));
      if (residual !== 'missing directory') {
        await mkdir(dirname(old), { recursive: true });
        await backup(db, old);
        await writeFile(marker, 'previous candidate');
      }
    } finally { db.close(); }
    if (residual === 'another company') {
      const foreign = new DatabaseSync(old);
      try { foreign.exec("UPDATE company_state SET company_id='other'"); } finally { foreign.close(); }
    }

    replaceCandidate.mockReset().mockRejectedValueOnce(eperm);
    const options: BaselinePreparation = {
      database, instanceRoot: root, engineLaunchId: 'fixture',
      write: async request => ({ state: request.operation === 'claim' ? 'claimed' : 'released' }),
      configurationFile: async () => { throw new Error('No configuration in fixture'); },
      pinReferences: async () => [], updater: { signBaseline },
    };
    Object.defineProperty(process, 'platform', { value: 'win32' });
    if (residual === 'same company') {
      await expect(prepareBaseline(options, updateId)).rejects.toBe(reachedSigner);
      expect(signBaseline).toHaveBeenCalledWith(expect.objectContaining({ updateId, references: [] }));
      expect(replaceCandidate).toHaveBeenCalledTimes(2);
    } else if (residual === 'another company') {
      await expect(prepareBaseline(options, updateId)).rejects.toThrow('Company database address mismatch');
      await expect(readFile(marker, 'utf8')).resolves.toBe('previous candidate');
      expect(signBaseline).not.toHaveBeenCalled();
    } else {
      await expect(prepareBaseline(options, updateId)).rejects.toBe(eperm);
      expect(signBaseline).not.toHaveBeenCalled();
    }
  } finally {
    Object.defineProperty(process, 'platform', platform);
    await rm(root, { recursive: true, force: true });
  }
});
