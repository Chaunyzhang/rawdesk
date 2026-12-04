import assert from 'node:assert/strict';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { CommandEnvelope, CompanyAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import { sendMessage } from '@rawdesk/conversations/mailbox';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';

// Exercise the unchanged storage and mailbox handlers in a fresh process on the same database.
const [, , path, address, root] = process.argv;
assert.ok(path && address && root);
const company = JSON.parse(address) as CompanyAddress;
const workspace = JSON.parse(root) as WorkspaceRef;
const owner: AuthenticatedCaller = { source: company, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const db = openCompanyDatabase({ path, company });
try {
  assert.equal(db.prepare("SELECT count(*) AS count FROM current_rows WHERE domain='extensions.skillVersion'").get()?.count, 2);
  const role = { ...company, roleId: 'ceo' };
  const command: CommandEnvelope<'conversation.send'> = {
    protocolMajor: 1, method: 'conversation.send', commandId: 'old-mail', target: company,
    params: {
      messageId: 'previous-version-letter', conversationId: 'owner/ceo', body: '原有处理器继续投信',
      recipients: [role], mentions: [role], workspace,
    },
  };
  const receipt = execute(companyTransactions(db, company), command, owner, { decide(reader) {
    const sent = sendMessage(command, { sender: { ...company, kind: 'owner', subjectId: 'owner' },
      workspace, hasRole: () => true, commitSequence: reader.commitSequence });
    return { status: 'received', result: sent.message, changes: sent.changes };
  } });
  assert.equal(receipt.status, 'received', JSON.stringify(receipt));
} finally { db.close(); }
