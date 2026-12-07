import assert from 'node:assert/strict';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { CommandEnvelope, WorldAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import { sendMessage } from '@rawdesk/conversations/mailbox';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';

// Exercise the unchanged storage and mailbox handlers in a fresh process on the same database.
const [, , path, address, root] = process.argv;
assert.ok(path && address && root);
const world = JSON.parse(address) as WorldAddress;
const workspace = JSON.parse(root) as WorkspaceRef;
const owner: AuthenticatedCaller = { source: world, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const db = openWorldDatabase({ path, world });
try {
  assert.equal(db.prepare("SELECT count(*) AS count FROM current_rows WHERE domain='extensions.skillVersion'").get()?.count, 2);
  const role = { ...world, roleId: 'ceo' };
  const command: CommandEnvelope<'conversation.send'> = {
    protocolMajor: 1, method: 'conversation.send', commandId: 'old-mail', target: world,
    params: {
      scope: 'world', worldId: world.worldId,
      messageId: 'previous-version-letter', conversationId: 'owner/ceo', body: '原有处理器继续投信',
      recipients: [role], mentions: [role], workspace,
    },
  };
  const receipt = execute(worldTransactions(db, world), command, owner, { decide(reader) {
    const sent = sendMessage(command, { sender: { ...world, kind: 'owner', subjectId: 'owner' },
      workspace, hasRole: () => true, commitSequence: reader.commitSequence });
    return { status: 'received', result: sent.message, changes: sent.changes };
  } });
  assert.equal(receipt.status, 'received', JSON.stringify(receipt));
} finally { db.close(); }
