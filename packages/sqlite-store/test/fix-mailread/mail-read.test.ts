import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Message, RecipientReceipt } from '@rawdesk/contracts/base';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { startCompanyReader, type CompanySnapshot } from '@rawdesk/sqlite-store/read-worker';
import { company, workspace } from '../task-2/letter.js';

const roleId = '岗"位';
const role = { ...company, roleId };
const peer = { ...company, roleId: 'peer' };

// Reference semantics of the original full snapshot, including receipt order.
function expected(rows: CompanySnapshot['rows'], after: number, conversationId?: string) {
  const visible = new Set<string>();
  for (const { ref, row } of rows) {
    if (ref.domain !== 'conversations.message') continue;
    const m = row.value as Message;
    if ((conversationId === undefined || m.conversationId === conversationId) &&
        (m.recipients.some(r => r.roleId === roleId) || (m.sender.kind === 'role' && m.sender.subjectId === roleId))) {
      visible.add(m.messageId);
    }
  }
  return rows.filter(({ ref, row, commitSequence }) => visible.has(String(row.value.messageId)) &&
    (ref.domain === 'conversations.delivery' ? commitSequence : Number(row.value.commitSequence)) > after);
}

it('reads ordered mailbox pages and later group receipts at the same company watermark', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mail-read-'));
  const options = { path: join(dir, 'company.sqlite'), company };
  const db = openCompanyDatabase(options);
  const reader = startCompanyReader(options);
  try {
    const put = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,?)');
    db.exec('BEGIN');
    for (let i = 1; i <= 210; i++) {
      // Several IDs per sequence exercise ordering across page boundaries.
      const seq = Math.ceil(i / 7);
      const messageId = '信/"' + i;
      const recipients = [[role, peer], [peer], [], [role]][i % 4]!;
      const message: Message = { conversationId: 'chat/' + (i % 3), messageId, recipients,
        sender: { ...company, kind: i % 4 === 1 || i % 8 === 0 ? 'owner' : 'role', subjectId: roleId },
        memberVersion: 1, workspace, body: '正文\n' + i, commandId: 'cmd/' + i, commitSequence: seq };
      put.run('conversations.message', messageId, JSON.stringify(message), seq);
      for (const recipient of recipients) {
        const delivery: RecipientReceipt = { messageId, recipient, memberVersion: 1, status: 'pending', commitSequence: seq };
        put.run('conversations.delivery', JSON.stringify([messageId, recipient.roleId]), JSON.stringify(delivery), seq);
      }
    }
    const update = db.prepare(`UPDATE current_rows SET commit_sequence = 31, version = 2,
      value_json = json_set(value_json, '$.status', ?, '$.commitSequence', 31) WHERE domain = 'conversations.delivery' AND id = ?`);
    update.run('received', JSON.stringify(['信/"8', peer.roleId]));
    update.run('consumed', JSON.stringify(['信/"4', roleId]));
    db.exec('UPDATE company_state SET commit_sequence = 31; COMMIT');

    const all = await reader.request({ domains: ['conversations.message', 'conversations.delivery'] });
    for (const after of [0, 15, 30, 31]) {
      for (const conversationId of [undefined, 'chat/1', 'absent']) {
        const mailbox = { roleId, after, ...(conversationId !== undefined && { conversationId }) };
        const result = await reader.request({ mailbox });
        expect(result.watermark).toBe(31);
        expect(JSON.stringify(result.rows)).toBe(JSON.stringify(expected(all.rows, after, conversationId)));
      }
    }
  } finally {
    await reader.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
