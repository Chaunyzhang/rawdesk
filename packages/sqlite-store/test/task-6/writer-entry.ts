import { serveCompanyWriter } from '@rawdesk/sqlite-store/writer';

export type FixtureRow = [domain: string, id: string, value: Record<string, unknown>];

serveCompanyWriter(() => ({
  decide(tx, command) {
    const rows = (command.params.rows as FixtureRow[]).map(([domain, id, value]) => {
      const ref = { domain, id };
      const version = tx.readRow(ref)?.version ?? 0;
      return { ref, expectedVersion: version, next: { version: version + 1, value } };
    });
    return { status: 'applied', result: {}, changes: { rows } };
  },
}));
