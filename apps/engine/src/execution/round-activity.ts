import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ActivityEvent, Message, RoleAddress } from '@rawdesk/contracts/base';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type { ActivityDetail, OriginalRecord, ReadRoundsParams, RoundActivityItem, RoundActivitySnapshot, RoundActivityView, VendorTurnCause } from '@rawdesk/contracts/original';
import type { OriginalSource, RoundAttempt, RoundRef, ToolProgressReading } from '@rawdesk/contracts/round';
import type { SessionToken } from '@rawdesk/contracts/work';
import type { AuthenticatedCaller, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import { localFailure } from '@rawdesk/device-transport/local';
import { originalId } from '@rawdesk/memory/originals';
import { roundActivitySourcesSql, type createSourceAccess } from '@rawdesk/sqlite-store/source-visibility';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { originalOwnership } from '../memory/consume-final.js';
import { messageSource } from './message-source.js';
import { attemptBatchesSql, attemptBatchKeys, attemptRef, intentRef, put, type RoundBatch } from './wake.js';

type Event = Omit<ActivityEvent, 'commitSequence'> & { commitSequence?: number };

type ControlStmts = {
  mappedByMsg: StatementSync;
  originalAuthor: StatementSync;
  pendingByMsg: StatementSync;
  interruptReceipt: StatementSync;
};
const controlStmtsCache = new WeakMap<DatabaseSync, ControlStmts>();
function controlStmts(db: DatabaseSync): ControlStmts {
  let cached = controlStmtsCache.get(db);
  if (!cached) {
    cached = {
      mappedByMsg: db.prepare(`SELECT record_id, conversation_id, sender_json
        FROM memory_message_map WHERE message_id=?`),
      originalAuthor: db.prepare(`SELECT value_json ->> '$.author' AS author FROM current_rows
        WHERE domain='memory.original' AND id=?`),
      pendingByMsg: db.prepare(`SELECT record_id, conversation_id, payload_json FROM memory_pending_sources
        WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`),
      interruptReceipt: db.prepare(`SELECT principal,subject_id FROM command_receipts
        WHERE command_id=? AND request_json ->> '$.method'='occupancy.interrupt'
          AND request_json ->> '$.params.round.attemptId'=? LIMIT 1`),
    };
    controlStmtsCache.set(db, cached);
  }
  return cached;
}

// Anchor the exact committed transition in the same source feed as driver reports.
// Memory indexes the anchor independently of the originating business transaction.
export function collectControlEvent(db: DatabaseSync, tx: WriteTransaction, event: Event, caller: AuthenticatedCaller, observedAtMs: number) {
  const cs = controlStmts(db);
  let round: RoundRef | undefined;
  let mail: Message | undefined;
  let approval: ManagedAction | undefined;
  if (event.kind === 'occupancy.interrupt' || event.kind === 'conversations.roundDelivery') {
    round = event.data.round as RoundRef | undefined;
  }
  let mailRecordId: string | undefined;
  let mailContext: { sender?: Message['sender']; conversationId?: string } | undefined;
  if (event.kind === 'conversations.roundDelivery' && event.causeId) {
    mail = tx.readRow({ domain: 'conversations.message', id: event.causeId })?.value as Message | undefined;
    const mapped = cs.mappedByMsg.get(event.causeId) as {
      record_id?: unknown; conversation_id?: unknown; sender_json?: unknown;
    } | undefined;
    if (mail) {
      mailContext = { sender: mail.sender, conversationId: mail.conversationId };
      mailRecordId = mapped?.record_id
        ? String(mapped.record_id)
        : originalId(messageSource(db, tx.world, mail.messageId));
    } else if (mapped?.record_id) {
      mailRecordId = String(mapped.record_id);
      const originalAuthor = cs.originalAuthor.get(mailRecordId) as { author?: unknown } | undefined;
      const author = originalAuthor?.author && typeof originalAuthor.author === 'string'
        ? JSON.parse(originalAuthor.author) as Message['sender']
        : typeof mapped.sender_json === 'string'
          ? JSON.parse(mapped.sender_json) as Message['sender']
          : undefined;
      mailContext = {
        ...(typeof mapped.conversation_id === 'string' && { conversationId: mapped.conversation_id }),
        ...(author && { sender: author }),
      };
    } else {
      const pending = cs.pendingByMsg.get(event.causeId) as { record_id?: unknown; conversation_id?: unknown; payload_json?: unknown } | undefined;
      if (pending?.record_id) {
        mailRecordId = String(pending.record_id);
        let pendingSender: Message['sender'] | undefined;
        if (typeof pending.payload_json === 'string') {
          try {
            const parsed = JSON.parse(pending.payload_json) as { sender?: Message['sender'] };
            if (parsed.sender) pendingSender = parsed.sender;
          } catch { /* ignore */ }
        }
        mailContext = {
          ...(typeof pending.conversation_id === 'string' && { conversationId: pending.conversation_id }),
          ...(pendingSender && { sender: pendingSender }),
        };
      }
    }
  } else if (['approvals.approved', 'approvals.consumed', 'approvals.result'].includes(event.kind) && event.causeId) {
    approval = tx.readRow({ domain: 'approvals.action', id: event.causeId })?.value as ManagedAction | undefined;
    round = approval?.binding.originalAction.round;
  }
  if (!round) return;
  const ref = { domain: 'memory.roundSource', id: event.eventId };
  if (tx.readRow(ref)) return;
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value as RoundAttempt | undefined;
  if (!attempt) return;
  const conversationId = mailContext?.conversationId ?? tx.readRow(intentRef(round.attemptId))?.value.conversationId as string | undefined;
  // Later vendor acknowledgements carry the original interrupt command ID.
  const initiating = event.kind === 'occupancy.interrupt'
    ? cs.interruptReceipt.get(event.commandId, round.attemptId)
    : undefined;
  const author = mailContext?.sender ?? { ...tx.world, kind: initiating ? initiating.principal as Message['sender']['kind'] : caller.principal,
    subjectId: initiating ? String(initiating.subject_id) : caller.subjectId };
  const owner = originalOwnership(tx.world.worldId, attempt.binding);
  const source: OriginalSource = { ...owner, holder: { deviceId: tx.world.deviceId, instanceId: tx.world.instanceId },
    sourceId: event.eventId, originalRef: event.eventId, round, settingsVersion: attempt.binding.settingsVersion,
    commandId: event.commandId, causeId: event.causeId ?? event.commandId };
  const evRef = { domain: 'execution.finalEvidence', id: source.sourceId };
  const evVersion = tx.readRow(evRef)?.version ?? 0;
  tx.apply({
    rows: [
      {
        ref: evRef,
        expectedVersion: evVersion,
        next: {
          version: evVersion + 1,
          value: {
            ...source, kind: 'result', author,
            activity: { kind: event.kind === 'occupancy.interrupt' ? 'interrupt' : event.kind === 'conversations.roundDelivery' ? 'intervention' : 'approval' },
            sourceSequence: event.commitSequence ?? tx.commitSequence, ...owner, occurredAtMs: observedAtMs, ...(conversationId && { conversationId }),
            ...(approval && { approvalAction: approval.binding.originalAction }),
            body: JSON.stringify({
              ...event.data,
              ...(event.causeId && mailContext && { messageId: event.causeId }),
              ...(mailRecordId && { recordId: mailRecordId }),
            }),
          },
        },
      },
      { ref, expectedVersion: 0, next: { version: 1, value: source } },
    ],
  });
}

type Source = Pick<RoundActivityItem, 'round' | 'holder' | 'sourceId' | 'body' | 'conversationId'> & {
  kind: OriginalRecord['kind']; sourceSequence?: number; activity?: ActivityDetail; originalRef?: string; author?: OriginalRecord['author'];
};

function toolFact(body: string): { kind?: string; subtype?: string; toolCallId?: string; toolName?: string; input?: unknown; activityVersion?: number } | undefined {
  try { return JSON.parse(body); } catch { return undefined; }
}

function detail(source: Source): ActivityDetail {
  if (source.activity) return { ...source.activity };
  if (source.kind === 'correction') return { kind: 'intervention' };
  if (source.kind === 'approval' || source.kind === 'rejection') return { kind: 'approval' };
  if ((source.kind === 'message' && source.author?.kind === 'role' && source.author.subjectId === source.round.role.roleId) ||
      (source.kind === 'reply' && source.author?.kind !== 'owner')) return { kind: 'speech' };
  if (source.kind === 'action' || source.kind === 'result') {
    // Older driver sources carry the tool use ID in the durable source key.
    const fact = toolFact(source.body);
    if (fact?.kind === 'driver.terminal') return { kind: 'terminal' };
    if (fact?.kind === 'driver.toolRequest') return {
      kind: fact.toolName === 'Bash' || fact.toolName === 'PowerShell' ? 'command' : 'toolCall',
      ...(fact.toolCallId && { toolCallId: fact.toolCallId }), ...(fact.toolName && { toolName: fact.toolName }),
    };
    if (source.kind === 'result') {
      let key;
      try { key = JSON.parse(source.sourceId); } catch { /* non-driver source */ }
      if (Array.isArray(key) && typeof key[3] === 'string') return { kind: 'toolResult', toolCallId: key[3] };
    }
    return { kind: source.kind === 'action' ? 'toolCall' : 'vendorEvent' };
  }
  return { kind: 'message' };
}

function missing(view: RoundActivityView) {
  const shellCalls = new Set<string>(), knownFiles = new Set<string>();
  const calls = new Set<string>(), inputs = new Set<string>(), results = new Set<string>();
  for (const { activity: a, body } of view.items) {
    if (a.toolCallId) {
      if (a.kind === 'command') shellCalls.add(a.toolCallId);
      if (a.files !== undefined) knownFiles.add(a.toolCallId);
      if (['toolCall', 'command', 'subagent', 'approval'].includes(a.kind)) {
        calls.add(a.toolCallId);
        const fact = toolFact(body);
        if (fact?.kind === 'driver.toolRequest') {
          if (fact.input !== undefined) inputs.add(a.toolCallId);
        } else if (a.toolName && body !== '厂商未提供') inputs.add(a.toolCallId);
      }
      if (a.kind === 'toolResult') results.add(a.toolCallId);
    }
    if (a.kind === 'toolResult' && body === '厂商未提供') view.unavailable.push({ field: 'result', ...(a.toolCallId && { toolCallId: a.toolCallId }), reason: '厂商未提供' });
  }
  for (const toolCallId of shellCalls) if (!knownFiles.has(toolCallId))
    view.unavailable.push({ field: 'fileChange', toolCallId, reason: '厂商未提供' });
  if (view.terminalSourceId) for (const id of calls) {
    if (!results.has(id)) view.unavailable.push({ field: 'result', toolCallId: id, reason: '厂商未提供' });
  }
  for (const id of new Set([...calls, ...results])) if (!inputs.has(id)) view.unavailable.push({ field: 'input', toolCallId: id, reason: '厂商未提供' });
}

function hideCompletedProgress(view: RoundActivityView) {
  if (!view.latestProgress) return;
  const completedTools = new Set<string>();
  const completedTasks = new Set<string>();
  for (const { activity, body } of view.items) {
    const { kind, toolCallId, taskId } = activity;
    if (kind === 'toolResult' && toolCallId && taskId === undefined) completedTools.add(toolCallId);
    if (taskId && (kind === 'backgroundTask' || kind === 'subagent') && toolFact(body)?.subtype === 'task_notification') {
      completedTasks.add(taskId);
    }
  }
  const active = view.latestProgress.filter(({ toolCallId, taskId }) =>
    !(toolCallId && completedTools.has(toolCallId)) && !(taskId && completedTasks.has(taskId)));
  if (active.length) view.latestProgress = active;
  else delete view.latestProgress;
}

function mergeToolCalls(items: RoundActivityItem[]) {
  const calls = new Map<string, RoundActivityItem>();
  const merged: RoundActivityItem[] = [];
  for (const item of items) {
    const { kind, toolName, toolCallId } = item.activity;
    if (!toolCallId || !(kind === 'toolCall' || kind === 'command' || (kind === 'subagent' && toolName && !item.activity.taskId))) {
      merged.push(item);
      continue;
    }
    const previous = calls.get(toolCallId);
    if (!previous) {
      calls.set(toolCallId, item);
      merged.push(item);
    } else {
      // Prefer the vendor's original input for display. Every source, including
      // the driver's interception record, remains addressable independently.
      const sources = [...(previous.relatedSourceIds ?? []), item.sourceId];
      if (toolFact(previous.body)?.kind === 'driver.toolRequest' && toolFact(item.body)?.kind !== 'driver.toolRequest') {
        sources[sources.length - 1] = previous.sourceId;
        Object.assign(previous, item);
      }
      previous.relatedSourceIds = sources;
    }
  }
  return merged;
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function pageConflict(correlationId: string, location: 'part' | 'atWatermark' | 'atSourceSequence') {
  return { error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst', location, correlationId } };
}

function sourcePage(snapshot: RoundActivitySnapshot, sourceId: string, max: number, offset: number) {
  if (!offset && jsonBytes(snapshot) <= max) return snapshot;
  const view = snapshot.rounds[0];
  if (!view) throw pageConflict(snapshot.position.snapshotId, 'part');
  const item = view.items[0], progress = view.latestProgress?.[0];
  const bytes = Buffer.from(JSON.stringify(item ?? progress));
  if (offset >= bytes.length || (bytes[offset]! & 0xc0) === 0x80) throw localFailure('INVALID_ARGUMENT');
  const chunk = { sourceId, offsetBytes: offset, totalBytes: bytes.length, text: '',
    bodyBytes: Buffer.byteLength(item?.body ?? progress?.body ?? ''),
    ...(item?.activity.vendorResult !== undefined && { vendorResultBytes: Buffer.byteLength(item.activity.vendorResult) }) };
  const filter = progress ? { ...snapshot.position.filter, atSourceSequence: progress.sourceSequence } : snapshot.position.filter;
  const page: RoundActivitySnapshot = { rounds: [], position: { ...snapshot.position, filter, complete: false },
    sourceChunk: chunk, nextPart: Number.MAX_SAFE_INTEGER };
  const baseBytes = jsonBytes(page) - 2;
  // Size the actual JSON, including escaped quotes, backslashes and control characters.
  let low = 0, high = Math.min(bytes.length - offset, max);
  while (low < high) {
    const n = Math.ceil((low + high) / 2);
    const text = bytes.toString('utf8', offset, offset + n);
    if (baseBytes + Buffer.byteLength(JSON.stringify(text)) <= max) low = n;
    else high = n - 1;
  }
  let end = offset + low;
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  if (end <= offset) throw localFailure('INVALID_ARGUMENT', 'maxBytes');
  chunk.text = bytes.toString('utf8', offset, end);
  if (end < bytes.length) page.nextPart = end;
  else { delete page.nextPart; page.position.complete = true; }
  return page;
}

function boundedSnapshot(snapshot: RoundActivitySnapshot, max: number, start: number) {
  if (!start && jsonBytes(snapshot) <= max) return snapshot;
  const result: RoundActivitySnapshot = { position: { ...snapshot.position }, rounds: [] };
  // Reserve room for the continuation even when the last record exactly fits.
  result.nextPart = Number.MAX_SAFE_INTEGER;
  const { target, filter } = snapshot.position;
  const { attemptId, cursor, afterSequence } = filter as ReadRoundsParams;
  const query = [target.deviceId, target.instanceId, target.worldId, target.roleId, attemptId, cursor, afterSequence];
  let seeking = start !== 0;
  let lastToken: number | undefined;
  for (const source of snapshot.rounds) {
    const { items, unavailable, latestProgress, ...header } = source;
    const view: RoundActivityView = { ...header, items: [], unavailable: [] };
    let attached = false;
    function append(key: readonly unknown[], add: () => void, undo: () => void) {
      // nextPart names the last entry delivered, so unrelated writes and
      // changes earlier in the window cannot shift the continuation.
      const identity = JSON.stringify([query, source.round.attemptId, key]);
      const token = 1 + createHash('sha256').update(identity).digest().readUIntBE(0, 6);
      if (seeking) {
        if (token === start) seeking = false;
        return true;
      }
      if (!attached) result.rounds.push(view);
      add();
      if (jsonBytes(result) <= max) {
        attached = true;
        lastToken = token;
        return true;
      }
      undo();
      if (!attached) result.rounds.pop();
      if (lastToken === undefined) throw localFailure('INVALID_ARGUMENT', 'maxBytes');
      result.nextPart = lastToken;
      result.position.complete = false;
      return false;
    }
    for (const item of items) {
      let displayed = item;
      if (jsonBytes(item.body) + jsonBytes(item.activity) > max / 4) {
        const fields = [`正文 ${Buffer.byteLength(item.body)} 字节`];
        if (item.activity.vendorResult !== undefined) fields.push(`厂商结果 ${Buffer.byteLength(item.activity.vendorResult)} 字节`);
        const { vendorResult, files, ...activity } = item.activity;
        if (files?.length) fields.push(`文件 ${files.length} 个`);
        displayed = { ...item, activity, body: `[已折叠：${fields.join('，')}。取全文：conversation.readRounds，使用本轮 attemptId 和本项 sourceId。]` };
      }
      if (!append(['item', item.recordId], () => view.items.push(displayed), () => view.items.pop())) return result;
    }
    // Updating a reading changes its database commit order, but not its place on a page.
    const progressEntries = (latestProgress ?? []).map(progress => ({
      id: JSON.stringify([source.round.attemptId, progress.toolCallId ? 'tool' : 'task', progress.toolCallId ?? progress.taskId]), progress,
    })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    for (const { id, progress } of progressEntries) {
      const reading = jsonBytes(progress.body) > max / 4 ? { ...progress,
        body: `[已折叠：正文 ${Buffer.byteLength(progress.body)} 字节。取全文：conversation.readRounds，用本轮 attemptId 和 sourceId=${id}。]` } : progress;
      if (!append(['progress', id], () => (view.latestProgress ??= []).push(reading), () => view.latestProgress?.pop())) return result;
    }
    const gapCounts = new Map<string, number>();
    for (const gap of unavailable) {
      const id = JSON.stringify([gap.field, gap.toolCallId]);
      const occurrence = gapCounts.get(id) ?? 0;
      gapCounts.set(id, occurrence + 1);
      if (!append(['gap', id, occurrence], () => view.unavailable.push(gap), () => view.unavailable.pop())) return result;
    }
    if (!items.length && !unavailable.length && !latestProgress?.length && !append(['empty'], () => {}, () => {})) return result;
  }
  if (seeking) throw pageConflict(snapshot.position.snapshotId, 'part');
  delete result.nextPart;
  return result;
}

export function toolProgressSource(holder: RoleAddress, sourceId: string, { round, reading }: { round: RoundRef; reading: ToolProgressReading }) {
  return { holder, sourceId, round, body: reading.body,
    activity: { kind: 'toolResult' as const, ...(reading.toolCallId && { toolCallId: reading.toolCallId }) } };
}

const lazyRoundStmt = (db: DatabaseSync, sql: string) => {
  let compiled: ReturnType<DatabaseSync['prepare']> | undefined;
  return () => (compiled ??= db.prepare(sql));
};
const sourceDomains = "('execution.finalEvidence','execution.mailSource','memory.original','execution.toolProgress')";
export { roundActivitySourcesSql };

export const roundInterventionEventsSql = `SELECT value_json ->> '$.body' AS body FROM current_rows
  WHERE domain IN ${sourceDomains} AND value_json ->> '$.round.attemptId'=?
    AND domain='execution.finalEvidence' AND value_json ->> '$.activity.kind'='intervention'`;

const attemptRowsSql = `SELECT id,value_json,commit_sequence FROM current_rows WHERE domain='occupancy.attempt'
    AND value_json ->> '$.binding.round.role.roleId'=?`;
const changedSql = `SELECT id AS attempt FROM current_rows WHERE domain='occupancy.attempt' AND commit_sequence>?
      AND value_json ->> '$.binding.round.role.roleId'=?
      UNION SELECT value_json ->> '$.round.attemptId' FROM current_rows
      WHERE domain IN ${sourceDomains} AND commit_sequence>? AND value_json ->> '$.round.role.roleId'=?
      UNION SELECT id FROM current_rows WHERE domain='execution.roundVendorTurn' AND commit_sequence>?
      AND value_json ->> '$.round.role.roleId'=?`;

function buildRoundActivityStmts(db: DatabaseSync) {
  return {
    token: lazyRoundStmt(db, 'SELECT value_json FROM current_rows WHERE domain=? AND id=?'),
    sourceAttempt: lazyRoundStmt(db, `SELECT value_json ->> '$.round.attemptId' AS attempt FROM current_rows
      WHERE domain IN ${sourceDomains} AND (id=? OR value_json ->> '$.sourceId'=?)
      AND value_json ->> '$.round.role.roleId'=? LIMIT 1`),
    attemptsChanged: lazyRoundStmt(db, `SELECT a.id,a.value_json,a.commit_sequence FROM (${changedSql}) c CROSS JOIN current_rows a
      WHERE a.domain='occupancy.attempt' AND a.id=c.attempt AND a.value_json ->> '$.binding.round.role.roleId'=? ORDER BY a.rowid`),
    attemptsChangedById: lazyRoundStmt(db, `SELECT a.id,a.value_json,a.commit_sequence FROM (${changedSql}) c CROSS JOIN current_rows a
      WHERE a.domain='occupancy.attempt' AND a.id=c.attempt AND a.value_json ->> '$.binding.round.role.roleId'=?
      AND a.id=? ORDER BY a.rowid`),
    attemptById: lazyRoundStmt(db, attemptRowsSql + ' AND id=?'),
    cursorBoundary: lazyRoundStmt(db, `SELECT rowid AS boundary FROM current_rows WHERE domain='occupancy.attempt'
      AND id=? AND value_json ->> '$.binding.round.role.roleId'=?`),
    attemptsPage: lazyRoundStmt(db, attemptRowsSql + ' ORDER BY rowid DESC LIMIT ?'),
    attemptsPageBefore: lazyRoundStmt(db, attemptRowsSql + ' AND rowid<? ORDER BY rowid DESC LIMIT ?'),
    vendorTurn: lazyRoundStmt(db, "SELECT value_json,commit_sequence FROM current_rows WHERE domain='execution.roundVendorTurn' AND id=?"),
    // The attempt index and SQLite's stored byte length keep skipped bodies out
    // of JS. Stop counting as soon as this round cannot fit in the window.
    sourceSizes: lazyRoundStmt(db, `SELECT octet_length(value_json) AS bytes FROM current_rows
      WHERE domain IN ${sourceDomains} AND value_json ->> '$.round.attemptId'=?`),
    sourcesAll: lazyRoundStmt(db, roundActivitySourcesSql(false)),
    sourcesById: lazyRoundStmt(db, roundActivitySourcesSql(true)),
    readRow: lazyRoundStmt(db, 'SELECT value_json FROM current_rows WHERE domain=? AND id=?'),
    attemptBatch: lazyRoundStmt(db, attemptBatchesSql),
    interventionEvents: lazyRoundStmt(db, roundInterventionEventsSql),
    originalCommit: lazyRoundStmt(db, `SELECT commit_sequence,value_json ->> '$.origin.messageId' AS dispatch_mail,
    value_json ->> '$.mail.messageId' AS delivery_mail,value_json ->> '$.actionId' AS action_id FROM current_rows WHERE domain=? AND id=?`),
    mappedMessage: lazyRoundStmt(db, `SELECT message_id, conversation_id, sender_json, recipients_json,
    author_kind, author_subject_id, world_id, commit_sequence FROM memory_message_map WHERE message_id=?`),
    pendingMessage: lazyRoundStmt(db, `SELECT created_commit_sequence AS commit_sequence FROM memory_pending_sources
    WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`),
    sentLetter: lazyRoundStmt(db, `SELECT m.value_json FROM current_rows m
    WHERE m.domain='conversations.message' AND m.id=? AND m.value_json ->> '$.sender.kind'='role'
    AND (m.value_json ->> '$.sender.deviceId',m.value_json ->> '$.sender.instanceId',
      m.value_json ->> '$.sender.worldId',m.value_json ->> '$.sender.subjectId')=(?,?,?,?)
    AND NOT EXISTS (SELECT 1 FROM current_rows old WHERE old.domain='execution.mailSource' AND old.id=m.id)`),
  };
}

const roundActivityStmtCache = new WeakMap<DatabaseSync, { prepare: DatabaseSync['prepare']; stmts: ReturnType<typeof buildRoundActivityStmts> }>();
function roundActivityStmts(db: DatabaseSync) {
  const cached = roundActivityStmtCache.get(db);
  if (cached && cached.prepare === db.prepare) return cached.stmts;
  const stmts = buildRoundActivityStmts(db);
  roundActivityStmtCache.set(db, { prepare: db.prepare, stmts });
  return stmts;
}

export function canReadRound(db: DatabaseSync, caller: AuthenticatedCaller, target: RoleAddress) {
  if (caller.principal === 'owner') return true;
  const session = (caller as AuthenticatedCaller & { session?: SessionToken }).session;
  if (!session || session.role.roleId !== caller.subjectId || session.role.worldId !== target.worldId ||
      session.role.deviceId !== target.deviceId || session.role.instanceId !== target.instanceId) return false;
  const token = roundActivityStmts(db).token().get('session.token', session.tokenDigest);
  return !!token && JSON.parse(String(token.value_json)).revoked === false;
}

// Called inside the world's read transaction. Source commits give the order.
// A late original or child report changes its original round at the new watermark.
export function readRoundActivity(db: DatabaseSync, request: WorkRequest<'conversation.readRounds'>, caller: AuthenticatedCaller,
  visible: (source: Pick<Source, 'holder' | 'sourceId'> & Partial<Source>) => boolean = () => true,
  roundSources?: ReturnType<typeof createSourceAccess>['roundSources'],
  window?: { maxSourceBytes: number; maxSources: number }): RoundActivitySnapshot {
  const { target, params } = request;
  if (!canReadRound(db, caller, target)) throw localFailure('ACCESS_DENIED', request.commandId);
  const stmts = roundActivityStmts(db);
  const position: RoundActivitySnapshot['position'] = { target, filter: params, connectionGeneration: 1,
    complete: true, watermark: watermark(db), snapshotId: request.commandId };
  const { afterSequence, cursor, sourceId } = params;
  let { attemptId } = params;
  if ((sourceId && (cursor || afterSequence !== undefined)) ||
      (params.part !== undefined && !params.maxBytes)) throw localFailure('INVALID_ARGUMENT', request.commandId);
  if (params.atSourceSequence !== undefined && !sourceId) throw localFailure('INVALID_ARGUMENT', request.commandId);
  if (!sourceId && !params.part && params.atWatermark !== undefined && params.atWatermark !== position.watermark)
    throw pageConflict(request.commandId, 'atWatermark');
  const role = target.roleId;
  if (sourceId && !attemptId) {
    const source = stmts.sourceAttempt().get(sourceId, sourceId, role);
    if (!source && params.part) throw pageConflict(request.commandId, 'part');
    if (!source) return { position, rounds: [] };
    attemptId = String(source.attempt);
  }
  let attempts;
  if (afterSequence !== undefined) {
    if (cursor !== undefined) throw localFailure('INVALID_ARGUMENT', request.commandId);
    // The sequence index restricts this pass to new commits, including late child work.
    attempts = attemptId
      ? stmts.attemptsChangedById().all(afterSequence, role, afterSequence, role, afterSequence, role, role, attemptId)
      : stmts.attemptsChanged().all(afterSequence, role, afterSequence, role, afterSequence, role, role);
  } else if (attemptId) {
    if (cursor !== undefined) throw localFailure('INVALID_ARGUMENT', request.commandId);
    attempts = stmts.attemptById().all(role, attemptId);
  } else {
    const before = cursor === undefined ? undefined : stmts.cursorBoundary().get(cursor, role)?.boundary;
    if (cursor !== undefined && before === undefined) throw localFailure('INVALID_ARGUMENT', request.commandId, 'params.cursor');
    const pageSize = 20;
    attempts = before !== undefined
      ? stmts.attemptsPageBefore().all(role, before, pageSize + 1)
      : stmts.attemptsPage().all(role, pageSize + 1);
    // Timeline only. Keep an entire attempt (including paired tool calls and
    // results) even when it alone exceeds the budget. readRounds uses its
    // own 20-round contract and lossless per-source paging.
    if (window && attempts.length > 1) {
      let bytes = 0, count = 0;
      const sizes = stmts.sourceSizes();
      scan: for (let i = 0; i < Math.min(pageSize, attempts.length); i++) {
        for (const row of sizes.iterate(attempts[i]!.id!)) {
          bytes += Number(row.bytes);
          if (++count > window.maxSources || bytes > window.maxSourceBytes) {
            attempts.length = Math.max(1, i);
            position.complete = false;
            break scan;
          }
        }
      }
    }
    if (!position.complete || attempts.length > pageSize) {
      if (attempts.length > pageSize) attempts.pop();
      position.complete = false;
      position.nextCursor = String(attempts.at(-1)!.id);
    }
    attempts.reverse(); // Keep the original chronological order within each page.
  }
  const rounds = new Map<string, { view: RoundActivityView; sequence: number; items: Map<string, RoundActivityItem> }>();
  // A round opened for a turn the CLI started on its own, or a round that turn ran on, names that turn.
  const vendorTurnStmt = stmts.vendorTurn();
  for (const r of attempts) {
    const { binding: { round }, state, terminalSourceId } = JSON.parse(String(r.value_json)) as RoundAttempt;
    const cause = vendorTurnStmt.get(round.attemptId);
    let vendorTurn: VendorTurnCause | undefined;
    if (cause) {
      const { parentRound, vendorTurnId, taskIds, disposition } = JSON.parse(String(cause.value_json)) as VendorTurnCause;
      vendorTurn = { parentRound, vendorTurnId, taskIds, disposition };
    }
    rounds.set(round.attemptId, { view: { round, state, ...(terminalSourceId && { terminalSourceId }),
      ...(vendorTurn && { vendorTurn }), items: [], unavailable: [] },
    sequence: Math.max(Number(r.commit_sequence), Number(cause?.commit_sequence ?? 0)), items: new Map() });
  }
  if (!rounds.size && params.part) throw pageConflict(request.commandId, 'part');
  if (!rounds.size) return { position, rounds: [] };
  const rows = params.sourceId
    ? stmts.sourcesById().iterate(JSON.stringify([...rounds.keys()]), params.sourceId, params.sourceId)
    : roundSources?.([...rounds.keys()]) ?? stmts.sourcesAll().iterate(JSON.stringify([...rounds.keys()]));
  const readRowStmt = stmts.readRow();
  const attemptBatchStmt = stmts.attemptBatch();
  const interventionEventsStmt = stmts.interventionEvents();
  const deliveredCorrections = new Map<string, Set<string>>();
  function isDeliveredCorrection(targetAttemptId: string, correctionId: string) {
    const input = readRowStmt.get('execution.mailInput', JSON.stringify([correctionId, role])) as { value_json?: unknown } | undefined;
    if (typeof input?.value_json === 'string' && JSON.parse(input.value_json).attemptId === targetAttemptId) return true;
    let delivered = deliveredCorrections.get(targetAttemptId);
    if (!delivered) {
      delivered = new Set<string>();
      const openRow = readRowStmt.get('execution.openInput', targetAttemptId) as { value_json?: unknown } | undefined;
      if (typeof openRow?.value_json === 'string') {
        const open = JSON.parse(openRow.value_json) as RoundBatch;
        for (const id of open.messageIds ?? []) {
          if (open.letters?.[id]?.state !== 'nextRound') delivered.add(id);
        }
      }
      const [lo, hi] = attemptBatchKeys(targetAttemptId);
      for (const refRow of attemptBatchStmt.all(lo, hi)) {
        const [, promptId] = JSON.parse(String(refRow.id)) as [string, string];
        const batchRow = readRowStmt.get('execution.mailBatch', promptId) as { value_json?: unknown } | undefined;
        if (typeof batchRow?.value_json !== 'string') continue;
        const batch = JSON.parse(batchRow.value_json) as RoundBatch;
        if (batch.sendEvidence?.state === 'notSent') continue;
        for (const id of batch.messageIds ?? []) {
          if (batch.letters?.[id]?.state !== 'nextRound') delivered.add(id);
        }
      }
      for (const ev of interventionEventsStmt.all(targetAttemptId)) {
        if (typeof ev.body !== 'string') continue;
        const body = toolFact(ev.body) as { messageId?: unknown; state?: unknown } | undefined;
        if (typeof body?.messageId === 'string' && (body.state === 'vendorAccepted' || body.state === 'consumed')) {
          delivered.add(body.messageId);
        }
      }
      deliveredCorrections.set(targetAttemptId, delivered);
    }
    return delivered.has(correctionId);
  }
  const originalCommit = stmts.originalCommit();
  const mappedMessage = stmts.mappedMessage();
  const pendingMessage = stmts.pendingMessage();
  function messageCommitSequence(messageId: unknown) {
    if (typeof messageId !== 'string') return;
    return originalCommit.get('conversations.message', messageId)?.commit_sequence
      ?? mappedMessage.get(messageId)?.commit_sequence
      ?? pendingMessage.get(messageId)?.commit_sequence;
  }
  function sourceSequence(source: Source) {
    if (source.kind === 'approval') {
      const card = originalCommit.get('approvals.approval', source.sourceId);
      return card?.action_id && originalCommit.get('approvals.action', card.action_id)?.commit_sequence;
    }
    if (source.kind === 'assignment') {
      const job = originalCommit.get('assignments.assignment', source.sourceId);
      return messageCommitSequence(job?.dispatch_mail);
    }
    if (source.kind === 'delivery') return originalCommit.get('assignments.delivery', source.sourceId)?.commit_sequence;
    if (source.kind === 'rejection') return originalCommit.get('approvals.decision', source.sourceId)?.commit_sequence;
    return messageCommitSequence(source.sourceId);
  }
  const sentLetter = stmts.sentLetter();
  function outgoingLetter(source: Source): Pick<Message, 'messageId' | 'conversationId' | 'recipients'> | undefined {
    if (source.author?.kind !== 'role' || source.author.subjectId !== role) return;
    let id;
    switch (source.kind) {
      case 'assignment': id = originalCommit.get('assignments.assignment', source.sourceId)?.dispatch_mail; break;
      case 'delivery': id = originalCommit.get('assignments.delivery', source.sourceId)?.delivery_mail; break;
      case 'message': case 'reply': case 'correction': id = source.sourceId; break;
      default: return;
    }
    const row = id && sentLetter.get(id, target.deviceId, target.instanceId, target.worldId, role);
    if (row) return JSON.parse(String(row.value_json)) as Message;
    if (typeof id !== 'string' || originalCommit.get('execution.mailSource', id)) return;
    const mapped = mappedMessage.get(id) as {
      message_id: string; conversation_id: string; sender_json?: string; recipients_json?: string;
      author_kind?: string; author_subject_id?: string; world_id?: string;
    } | undefined;
    if (mapped && mapped.author_kind === 'role' && mapped.author_subject_id === role && mapped.world_id === target.worldId) {
      if (typeof mapped.sender_json === 'string') {
        const sender = JSON.parse(mapped.sender_json) as Message['sender'];
        if (sender.deviceId !== target.deviceId || sender.instanceId !== target.instanceId || sender.worldId !== target.worldId) {
          return undefined;
        }
      }
      const recipients = typeof mapped.recipients_json === 'string'
        ? JSON.parse(mapped.recipients_json) as Message['recipients']
        : [];
      return { messageId: String(mapped.message_id), conversationId: String(mapped.conversation_id), recipients };
    }
  }
  let progressCommit: number | undefined;
  for (const r of rows) {
    if (r.domain === 'execution.toolProgress') {
      const progress = JSON.parse(String(r.value_json));
      if (!visible(toolProgressSource(target, String(r.id), progress))) continue;
      if (sourceId) progressCommit = Number(r.commit_sequence);
      const group = rounds.get(progress.round.attemptId)!;
      (group.view.latestProgress ??= []).push(progress.reading);
      group.sequence = Math.max(group.sequence, Number(r.commit_sequence));
      continue;
    }
    const source = (r.parsed ?? JSON.parse(String(r.value_json))) as Source;
    if (!visible(source)) continue;
    if (source.kind === 'correction' && !isDeliveredCorrection(source.round.attemptId, source.sourceId)) continue;
    const group = rounds.get(source.round.attemptId);
    if (!group) continue;
    const recordId = originalId(source);
    // The collected copy follows the immutable driver/source row. Keep its wire details and original order.
    if (group.items.has(recordId)) continue;
    group.sequence = Math.max(group.sequence, Number(r.commit_sequence));
    // Work and inbox commands can emit letters too. A reply edge in the memory graph
    // describes its cause, while the committed letter identifies its recipients.
    if (r.domain === 'memory.original' && (source.kind === 'message' || source.kind === 'reply') &&
        originalCommit.get('owner-inbox.source', source.sourceId)) continue;
    const letter = r.domain === 'memory.original' ? outgoingLetter(source) : undefined;
    const activity: ActivityDetail = letter ? { kind: 'speech', speechSource: 'message' } : detail(source);
    if (!letter && activity.kind === 'speech') {
      if (source.kind === 'reply' && (r.domain !== 'memory.original' || originalCommit.get('execution.mailSource', source.sourceId)))
        activity.speechSource = 'reply';
      else if (source.kind === 'action' || source.kind === 'message') activity.speechSource = source.kind;
    }
    const conversationId = letter?.conversationId ?? (activity.speechSource === 'reply' ? 'owner/' + role :
      activity.kind === 'intervention' || activity.kind === 'interrupt' || activity.kind === 'approval' ? source.conversationId : undefined);
    group.items.set(recordId, { ...(letter && { messageId: letter.messageId, recipients: letter.recipients }),
      ...(conversationId && { conversationId }), round: source.round, holder: source.holder, sourceId: source.sourceId, recordId,
      commitSequence: Number(source.sourceSequence ?? (r.domain === 'memory.original' ? sourceSequence(source) : undefined) ?? r.commit_sequence), activity, body: source.body });
  }
  const changed = [];
  for (const { view, sequence, items } of rounds.values()) {
    if (afterSequence !== undefined && sequence <= afterSequence) continue;
    view.items = [...items.values()].sort((a, b) => a.commitSequence - b.commitSequence);
    if (params.sourceId) {
      if (view.items.length || view.latestProgress?.length) changed.push(view);
      continue;
    }
    hideCompletedProgress(view);
    missing(view);
    view.items = mergeToolCalls(view.items);
    changed.push(view);
  }
  const snapshot = { rounds: changed, position };
  if (sourceId) {
    const reading = changed[0]?.latestProgress?.[0];
    if (params.atSourceSequence !== undefined && params.atSourceSequence !== reading?.sourceSequence)
      throw pageConflict(request.commandId, 'atSourceSequence');
    // Older clients return the first page's world watermark. Only a write
    // to this reading since that snapshot can invalidate its bytes.
    if (progressCommit !== undefined && params.atWatermark !== undefined && progressCommit > params.atWatermark)
      throw pageConflict(request.commandId, 'atWatermark');
    if (reading && params.part && params.atSourceSequence === undefined && params.atWatermark === undefined)
      throw pageConflict(request.commandId, 'atSourceSequence');
    return params.maxBytes ? sourcePage(snapshot, sourceId, params.maxBytes, params.part ?? 0) : snapshot;
  }
  return params.maxBytes ? boundedSnapshot(snapshot, params.maxBytes, params.part ?? 0) : snapshot;
}
