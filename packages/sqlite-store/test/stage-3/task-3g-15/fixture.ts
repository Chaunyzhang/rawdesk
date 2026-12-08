import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import type { ExecutionScope, RoleAddress, WorkspaceRef, WorldAddress } from '@rawdesk/contracts/base';

// Engine code, the Task-4 world fixture and the engine's own memory reconciliation, loaded as the tests of other
// packages do. The fixture's writer is the real world writer on a real world schema.
const load = (path: string) => import(new URL('../../../../../' + path, import.meta.url).href);
export const [task4, { letterCompletion }, { mailHandlers }, intervene, { execute }, consume, { mailEvidence }, { groupHandlers }] = await Promise.all([
  'apps/engine/test/stage-2/task-4/fixture.ts', 'apps/engine/src/runtime/final-collection.ts', 'apps/engine/src/server.ts',
  'apps/engine/src/execution/intervene.ts', 'packages/command-runtime/src/execute.ts', 'apps/engine/src/memory/consume-final.ts',
  'apps/engine/src/memory/mail-evidence.ts', 'packages/command-runtime/src/group-commands.ts',
].map(load));
export const { fixture, owner, world, host, ceo, editor, business, studio } = task4 as {
  fixture: (db?: DatabaseSync) => any; owner: AuthenticatedCaller; world: WorldAddress; host: { deviceId: string; instanceId: string };
  ceo: RoleAddress; editor: RoleAddress; business: (scopeId: string) => ExecutionScope; studio: WorkspaceRef;
};
const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));

export type Completed = { messageId: string; position: { commitSequence: number; ordinal: number }; deletedRows: number };

// Runs the deletion transactions the collection runs after a commit, until no review is left.
export function completion(db: DatabaseSync, writer: TransactionPort) {
  const letters = letterCompletion(db, world);
  return () => {
    const completed: Completed[] = [];
    while (letters.queued()) completed.push(...letters.complete(writer, owner).completed);
    return completed;
  };
}

// Sends one owner letter through the engine's public send handler on the given writer.
export function sender(writer: TransactionPort) {
  const send = intervene.interventionMailHandler(mailHandlers(presets, world)('conversation.send'));
  return (messageId: string, recipients: RoleAddress[], body = messageId + ' 原话。\n第二行', scope: ExecutionScope = business('a')) =>
    execute(writer, { commandId: 'send/' + messageId, protocolMajor: 1, method: 'conversation.send', target: world,
      params: { ...scope, conversationId: 'desk/' + recipients.map(role => role.roleId).join('+'), recipients, mentions: recipients,
        messageId, body, workspace: studio } }, owner, send);
}

// Dispatches an open offer from the CEO through the public dispatch handler on the given writer. It names no worker,
// so the letter only files the dispatcher's own copy, which no round takes.
export function offerer(f: any, writer: TransactionPort) {
  return (messageId: string, fields: Record<string, unknown> = {}) => execute(writer, { commandId: 'offer/' + messageId,
    protocolMajor: 1, method: 'assignments.dispatch', target: ceo, params: { ...business('a'), conversationId: 'offers', messageId,
      body: messageId + ' 原话。\n第二行', workspace: studio, ...fields } }, owner, f.assignments['assignments.dispatch']);
}

// Opens a group of the given roles and returns the owner's post to it, both through the public group handlers.
export function group(f: any, conversationId: string, members: RoleAddress[]) {
  const handlers = groupHandlers({ readBlindReply: () => undefined, trustedOwner: () => true });
  const run = (method: string, commandId: string, params: Record<string, unknown>) =>
    execute(f.writer, { method, commandId, protocolMajor: 1, target: world, params }, owner, handlers[method]);
  run('conversation.open', 'open/' + conversationId, { conversationId,
    members: members.map(({ roleId, ...address }) => ({ ...address, kind: 'role', subjectId: roleId })) });
  return (messageId: string, mentions: RoleAddress[]) => run('conversation.send', 'post/' + messageId,
    { kind: 'post', conversationId, messageId, body: messageId + ' 群帖原话。', mentions });
}

// The driver's input-consumed echo for an opened round, as the fixture's accept reports it.
export function echo(f: any, frame: any, messageIds: string[], requestId = 'echo/' + frame.permit.binding.round.attemptId) {
  const { header, tree, permit: { binding: { round } } } = frame;
  return f.write((tx: unknown) => intervene.ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...header }, tree, {
    kind: 'driver.consumed', header: { ...header, requestId }, target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 },
    messageIds, vendorRequestId: 'input/' + round.attemptId, evidenceRef: 'echo/' + round.attemptId }));
}

// Publishes pending memory the way the collection's reconciliation writes it.
export function reconcile(f: any) {
  const unexpected = () => { throw new Error('Unexpected collection source'); };
  const evidence = { mail: mailEvidence(f.db, world.worldId), event: () => [], round: unexpected, owner: unexpected, approval: unexpected };
  const entries = consume.readPendingChanges(f.db).map((change: unknown) => consume.resolvePendingChange(f.db, change, evidence));
  return f.write((tx: unknown) => consume.applyPendingCollection(f.db, world, tx, entries));
}

const count = (db: DatabaseSync, sql: string, ...args: string[]) => Number((db.prepare(sql).get(...args) as { n: number }).n);
const perRole = (domain: string) => `SELECT count(*) n FROM current_rows WHERE domain='${domain}' AND json_extract(id, '$[0]')=?`;

// Keys, bodies, exclusive rows and completion positions of one letter, table by table.
export function census(db: DatabaseSync, messageId: string, body?: string) {
  return {
    reviews: count(db, 'SELECT count(*) n FROM mail_completion_reviews WHERE message_id=?', messageId),
    message: count(db, "SELECT count(*) n FROM current_rows WHERE domain='conversations.message' AND id=?", messageId),
    deliveries: count(db, perRole('conversations.delivery'), messageId),
    roundDeliveries: count(db, perRole('conversations.roundDelivery'), messageId),
    inputs: count(db, perRole('execution.mailInput'), messageId),
    ordinals: count(db, `SELECT count(*) n FROM memory_fact_ordinals WHERE (fact_domain='conversations.message' AND fact_key=?1)
      OR (fact_domain IN ('conversations.delivery','conversations.roundDelivery','execution.mailInput') AND json_extract(fact_key, '$[0]')=?1)`, messageId),
    completions: count(db, 'SELECT count(*) n FROM memory_message_completions WHERE message_id=?', messageId),
    ...(body !== undefined && { bodies: bodies(db, body) }),
  };
}

// Where a body is still stored: every text column of every table, current rows by domain.
export function bodies(db: DatabaseSync, body: string) {
  const json = JSON.stringify(body).slice(1, -1);
  const found: string[] = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
    const columns = (db.prepare(`PRAGMA table_info(${name})`).all() as { name: string; type: string }[]).filter(c => c.type === 'TEXT');
    for (const column of columns) {
      if (name === 'current_rows') {
        for (const row of db.prepare(`SELECT domain FROM current_rows WHERE instr(${column.name}, ?1) > 0 OR instr(${column.name}, ?2) > 0`).all(body, json) as { domain: string }[])
          found.push('current_rows/' + row.domain);
      } else if (count(db, `SELECT count(*) n FROM ${name} WHERE instr(${column.name}, ?1) > 0 OR instr(${column.name}, ?2) > 0`, body, json)) found.push(name);
    }
  }
  return found.sort();
}

// Every table's row count, current rows by domain with their version sums, and the events' last rowid.
export function tables(db: DatabaseSync) {
  const state: Record<string, unknown> = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
    if (name === 'current_rows') {
      for (const row of db.prepare('SELECT domain, count(*) n, sum(version) v FROM current_rows GROUP BY domain').all() as { domain: string; n: number; v: number }[])
        state['current_rows/' + row.domain] = [row.n, row.v];
    } else state[name] = count(db, `SELECT count(*) n FROM ${name}`);
  }
  state['events/last'] = count(db, 'SELECT coalesce(max(rowid), 0) n FROM events');
  return state;
}

// What one deletion transaction changed, table by table.
export function changed(before: Record<string, unknown>, after: Record<string, unknown>) {
  const diff: Record<string, [unknown, unknown]> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) diff[key] = [before[key], after[key]];
  }
  return diff;
}
