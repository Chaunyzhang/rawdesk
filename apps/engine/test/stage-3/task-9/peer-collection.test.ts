import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { getValidator } from '@rawdesk/contracts/original/validate';
import type { CompanyAddress, Message } from '@rawdesk/contracts/base';
import { applyFinalCollection, readFinalChanges, readFinalPosition, resolveFinalChange } from '../../../src/memory/consume-final.js';
import { mailEvidence } from '../../../src/memory/mail-evidence.js';
import { A, B, editor, proofCompany } from './fixture.js';

it.each(['incoming', 'owner-outgoing', 'empty-incoming', 'empty-owner-outgoing', 'legacy-empty-incoming'] as const)('collects or advances over %s cross-company mail', async direction => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-9-memory-'));
  let holder: ReturnType<typeof proofCompany> | undefined;
  try {
    holder = proofCompany(root, A);
    const workspace = holder.workspace;
    const other: CompanyAddress = B;
    const sequence = holder.commit('fixture.mail', tx => {
      const incoming = direction.endsWith('incoming');
      const mail: Message<'wire'> = { conversationId: 'thread', messageId: 'letter', commandId: 'command', body: '正文',
        scope: 'company', companyId: A.companyId, memberVersion: 1, commitSequence: tx.commitSequence,
        sender: { ...(incoming ? other : A), kind: incoming ? 'role' : 'owner', subjectId: incoming ? 'foreign-role' : 'owner' },
        recipients: direction.includes('empty-') ? [] : [editor(incoming ? A : other)], workspace };
      tx.apply({ rows: [{ ref: { domain: 'conversations.message', id: mail.messageId }, expectedVersion: 0,
        next: { version: 1, value: mail } }] });
      return tx.commitSequence;
    });
    const [change] = readFinalChanges(holder.db, sequence - 1);
    const unexpected = () => { throw new Error('Unexpected collection source'); };
    const evidence: Parameters<typeof resolveFinalChange>[2] = { mail: mailEvidence(holder.db, A.companyId),
      event: unexpected, round: unexpected, owner: unexpected, approval: unexpected };
    const entries = resolveFinalChange(holder.db, change!, evidence);
    const context = holder.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.mailContext' AND id='letter'").get();
    if (direction === 'legacy-empty-incoming') {
      // Model the invalid but committed context written by a pre-fix binary.
      holder.db.prepare("DELETE FROM current_rows WHERE domain='execution.mailSkipped' AND id='letter'").run();
      holder.commit('fixture.legacy-context', tx => tx.apply({ rows: [{ ref: { domain: 'execution.mailContext', id: 'letter' },
        expectedVersion: 0, next: { version: 1, value: { occurredAtMs: 1, scope: 'company', companyId: A.companyId } } }] }));
      expect(resolveFinalChange(holder.db, change!, evidence)).toEqual([]);
    }
    if (direction === 'incoming') {
      expect(entries).toMatchObject([{ record: { role: editor(A), author: { ...B, subjectId: 'foreign-role' } } }]);
      expect(getValidator('#/definitions/MailContext')(JSON.parse(String(context?.value_json)))).toBe(true);
    } else {
      expect(entries).toEqual([]);
      expect(context).toBeUndefined();
    }
    holder.commit('memory.collectFinal', tx => applyFinalCollection(tx, { after: 0, sequence, entries: [...entries] }));
    expect(readFinalPosition(holder.db)).toEqual({ throughSequence: sequence });
  } finally {
    try { await holder?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
