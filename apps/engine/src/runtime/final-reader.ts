import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { ApprovalError } from '@rawdesk/approvals/decision';
import { workViews } from '@rawdesk/command-runtime/assignment-commands';
import { readApprovalCard } from '@rawdesk/command-runtime/managed-action';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type { Message, RecipientReceipt } from '@rawdesk/contracts/base';
import type { Correction, InterruptReceipt } from '@rawdesk/contracts/intervention';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { OriginalSource, RoundAttempt } from '@rawdesk/contracts/round';
import type { Assignment, Delivery, SessionToken } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { originalId } from '@rawdesk/memory/originals';
import { interruptCommandRef } from '@rawdesk/occupancy/interrupt';
import { readOriginalGraph, workRecordId, type GraphAccess } from '@rawdesk/search-views/original-links';
import {
  startCompanyThread, serveCompanyThread, verifyCompany, watermark, type CompanyDatabase,
} from '@rawdesk/sqlite-store/company-db';
import { wakesRole, type CompanySnapshot } from '@rawdesk/sqlite-store/read-worker';
import type { ManagedToolSource } from '@rawdesk/system-integrations/git/managed-tools';
import { type ApprovalReader, lookupTool } from '../execution/approval-commands.js';
import { failure } from '../execution/broker.js';
import { readRoundActivity } from '../execution/round-activity.js';
import { deliveryRef } from '../execution/wake.js';
import {
  committedMail, finalRoundSource, readFinalChanges, readFinalPosition, resolveFinalChange, originalOwnership,
  type FinalChange, type FinalEvidence,
} from '../memory/consume-final.js';
import { type Start, companyFile } from './writer-config.js';

type SourceContext = ReturnType<FinalEvidence['mail']>;
type FinalQuery =
  | { kind: 'position' } | { kind: 'changes'; after: number } | { kind: 'resolve'; change: FinalChange }
  | { kind: 'roundActivity'; request: WorkRequest<'conversation.readRounds'>; caller: AuthenticatedCaller }
  | { kind: 'graph'; request: WorkRequest<'memory.graph'>; caller: AuthenticatedCaller }
  | { kind: 'assignment'; request: WorkRequest<'assignments.read'>; caller: AuthenticatedCaller }
  | { kind: 'assignments'; request: WorkRequest<'assignments.list'> }
  | { kind: 'approval'; request: WorkRequest<'approvals.read'>; caller: AuthenticatedCaller; source?: ManagedToolSource | null; stored?: boolean }
  | { kind: 'controlReadings'; request: WorkRequest<'occupancy.controlReadings'> }
  | { kind: 'status'; request: WorkRequest<'occupancy.interruptStatus' | 'conversation.deliveryStatus'> };


export function createFinalReaders(entry: URL) {
  const startFinalReader = (options: CompanyDatabase) =>
    startCompanyThread<FinalQuery, unknown, CompanyDatabase & { finalReader: true }>(entry, { ...options, finalReader: true });
  const finalReaders = new Map<string, ReturnType<typeof startFinalReader>>();
  function finalReader(options: Start, companyId: string) {
    const path = companyFile(options, companyId);
    let reader = finalReaders.get(path);
    if (!reader) {
      reader = startFinalReader({ path, company: { ...options.instance, companyId } });
      finalReaders.set(path, reader);
    }
    return reader;
  }
  const closeFinalReaders = () => Promise.all([...finalReaders.values()].map(reader => reader.close()));
  return { finalReader, closeFinalReaders };
}
export type FinalReaders = ReturnType<typeof createFinalReaders>;

export function serveFinalReader(options: CompanyDatabase) {
  const db = new DatabaseSync(options.path, { readOnly: true });
  const { company } = options;
  verifyCompany(db, company);
  const byKey = db.prepare('SELECT * FROM current_rows WHERE domain=? AND id=?');
  function row<T>(domain: string, id: string): T | undefined {
    const result = byKey.get(domain, id);
    return result && JSON.parse(String(result.value_json));
  }
  function required<T>(domain: string, id: string): T {
    const value = row<T>(domain, id);
    if (!value) throw new Error('Missing source ' + domain + '/' + id);
    return value;
  }
  // The message that woke a round can itself be a dispatch or a delivery. Use
  // its canonical source key for reply edges, as for the assignment projection.
  function messageSource(messageId: string) {
    const mail = required<Message<'wire'>>('conversations.message', messageId);
    if (mail.causeKind === 'assignment' && mail.causeId) {
      const assignment = row<Assignment>('assignments.assignment', mail.causeId);
      if (assignment?.origin.messageId === messageId) return { holder: company, sourceId: assignment.assignmentId };
      const delivery = db.prepare("SELECT id FROM current_rows WHERE domain='assignments.delivery' AND json_extract(value_json,'$.mail.messageId')=?").get(messageId);
      if (delivery) return { holder: company, sourceId: String(delivery.id) };
    }
    return { holder: company, sourceId: messageId };
  }
  const evidence: FinalEvidence = {
    mail(id) {
      const mail = required<Message<'wire'>>('conversations.message', id);
      const reply = row<OriginalSource<'wire'> & SourceContext>('execution.mailSource', id);
      const correction = row<Correction>('conversations.correction', id)?.originalAction;
      const source = correction ?? reply;
      const context = reply ?? row<SourceContext>('execution.mailContext', id);
      if (!context) throw new Error('Missing original mail time: ' + id);
      const role = source?.round.role ?? context.role;
      if (!role) throw new Error('Missing original mail role: ' + id);
      return { ...originalOwnership(company.companyId, mail.scope || mail.businessId ? mail : context),
        occurredAtMs: context.occurredAtMs, role,
        ...(source ? { round: source.round, settingsVersion: source.settingsVersion } :
          context.round && { round: context.round, settingsVersion: context.settingsVersion }),
        ...(mail.causeKind === 'message' && mail.causeId && { replyTo: messageSource(mail.causeId) }) };
    },
    round(source) {
      const { kind, body, businessId, companyId, scope, occurredAtMs, conversationId, author, approvalAction } =
        required<OriginalRecord<'wire'> & { approvalAction?: OriginalSource }>('execution.finalEvidence', source.sourceId);
      if (kind !== 'result' && kind !== 'action') throw new Error('Invalid round source');
      return { kind, ...(approvalAction && { approvalAction }), context: { body, ...(businessId && { businessId }), ...(scope && { scope }), ...(companyId && { companyId }), occurredAtMs, ...(conversationId !== undefined && { conversationId }),
        author: author ?? { ...company, kind: 'role', subjectId: source.round.role.roleId } } };
    },
    approval(approval) {
      const { binding } = required<ManagedAction>('approvals.action', approval.actionId);
      const mail = required<Message<'wire'>>('conversations.message', binding.mailbox.messageId);
      const { occurredAtMs } = required<SourceContext>('execution.mailContext', mail.messageId);
      return { author: mail.sender, body: mail.body, occurredAtMs, commandId: mail.commandId };
    },
    owner: () => ({ ...company, kind: 'owner', subjectId: 'owner' }),
    event: () => [],
  };
  function access(caller: AuthenticatedCaller): GraphAccess {
    return { canFollow: () => true, canRead() {
      if (caller.principal === 'owner') return true;
      const session = (caller as ReturnType<typeof sessionCaller>).session;
      return !!session && isDeepStrictEqual({ ...company, roleId: session.role.roleId }, session.role) &&
        row<SessionToken>('session.token', session.tokenDigest)?.revoked === false;
    } };
  }
  function snapshot(): CompanySnapshot { return { watermark: watermark(db), rows: [], events: [] }; }
  function append(page: CompanySnapshot, result: ReturnType<typeof byKey.get>) {
    if (result) page.rows.push({ ref: { domain: String(result.domain), id: String(result.id) },
      row: { version: Number(result.version), value: JSON.parse(String(result.value_json)) }, commitSequence: Number(result.commit_sequence) });
  }
  function status(request: WorkRequest<'occupancy.interruptStatus' | 'conversation.deliveryStatus'>) {
    const page = snapshot();
    if (request.method === 'occupancy.interruptStatus') {
      const ref = interruptCommandRef(request.target, request.params.commandId);
      append(page, byKey.get(ref.domain, ref.id));
      const id = page.rows[0]?.row.value.attemptId;
      if (typeof id === 'string') append(page, byKey.get('occupancy.interrupt', id));
    } else {
      const commandId = request.params.commandId!;
      const ids = row<{ messageIds: string[] }>('execution.mailCommand', commandId)?.messageIds;
      for (const id of ids ?? []) {
        const key = deliveryRef(id, request.target.roleId);
        const delivered = row<RecipientReceipt>(key.domain, key.id);
        if (!isDeepStrictEqual(request.target, delivered?.recipient)) continue;
        const fact = byKey.get('conversations.roundDelivery', key.id);
        if (fact) append(page, fact);
        else if (delivered?.status === 'pending') {
          const mail = required<Message<'wire'>>('conversations.message', id);
          const assignment = mail.causeId && row<Assignment>('assignments.assignment', mail.causeId);
          if ((!assignment || assignment.origin.messageId !== id || assignment.offeredTo?.roleId === request.target.roleId) &&
              wakesRole(db, request.target, mail)) append(page, byKey.get('conversations.message', id));
        }
        if (isDeepStrictEqual(row<Correction>('conversations.correction', id)?.message.role, request.target))
          append(page, byKey.get('conversations.correction', id));
      }
    }
    return page;
  }
  serveCompanyThread<FinalQuery, unknown>(query => {
    if (query.kind === 'graph') {
      const { request } = query;
      const { recordId, source, ...filter } = request.params;
      // Conversation tools return message IDs. Dispatch and delivery messages
      // are collected under their domain object's source ID.
      let sourceKey = source;
      let localId = source?.sourceId;
      if (recordId && !byKey.get('memory.original', recordId)) {
        let parts;
        try { parts = JSON.parse(recordId); } catch { /* local source ID */ }
        if (Array.isArray(parts) && parts.length === 3 && typeof parts[0] === 'string' && typeof parts[1] === 'string' && typeof parts[2] === 'string' &&
            ((parts[0] === company.deviceId && parts[1] === company.instanceId) || row<OriginalSource>('memory.roundSource', parts[2]))) {
          localId = parts[2];
          sourceKey = { holder: { deviceId: parts[0], instanceId: parts[1] }, sourceId: parts[2] };
        } else localId = recordId;
      }
      if (localId && (!sourceKey || (sourceKey.holder.deviceId === company.deviceId && sourceKey.holder.instanceId === company.instanceId)) &&
          row<Message>('conversations.message', localId)) sourceKey = messageSource(localId);
      if (localId && !sourceKey) sourceKey = row<OriginalSource>('memory.roundSource', localId) ?? { holder: company, sourceId: localId };
      const params = sourceKey ? { ...filter, recordId: originalId(sourceKey) } : request.params;
      const grants = access(query.caller);
      const graph = readOriginalGraph(db, { ...request, params }, grants, 1);
      if (graph.status === 'empty' && localId) {
        const source = row<OriginalSource>('memory.roundSource', localId);
        const reply = byKey.get('execution.mailSource', localId);
        const raw = source && evidence.round(source);
        const pending = raw && source ? finalRoundSource(raw.kind, source, raw.context, raw.replyTo, raw.approvalAction).record :
          reply ? committedMail(db, localId, Number(reply.commit_sequence), evidence.mail(localId, Number(reply.commit_sequence))).record : undefined;
        if (pending && originalId(pending) === (params.recordId ?? originalId(request.params.source!)) && grants.canRead(pending)) {
          graph.items.push(pending);
          graph.status = 'ok';
        }
      }
      graph.position.filter = request.params;
      return graph;
    }
    db.exec('BEGIN');
    try {
      switch (query.kind) {
        case 'roundActivity': return readRoundActivity(db, query.request, query.caller);
        case 'position': return readFinalPosition(db);
        case 'changes': return readFinalChanges(db, query.after);
        case 'resolve': return resolveFinalChange(db, query.change, evidence);
        case 'status': return status(query.request);
        case 'controlReadings': {
          const { params: { round }, target, commandId } = query.request;
          const attempt = row<RoundAttempt>('occupancy.attempt', round.attemptId);
          if (!attempt || !isDeepStrictEqual(target, round.role) || !isDeepStrictEqual(attempt.binding.round, round))
            throw localFailure('INVALID_ARGUMENT', commandId);
          return { tree: attempt.tree, lastControl: row<InterruptReceipt>('occupancy.interrupt', round.attemptId) };
        }
        case 'approval': {
          const tx: ApprovalReader = { company, readRow(ref) {
            const r = byKey.get(ref.domain, ref.id);
            return r && { version: Number(r.version), value: JSON.parse(String(r.value_json)) };
          } };
          let observe: string | undefined;
          try {
            const card = readApprovalCard(tx, query.request.params, query.caller, query.stored ? undefined : (tx, id) => {
              if (query.source === undefined) observe = id;
              return lookupTool(query.source)(tx, id);
            });
            if (observe) return { observe, pinBase: card.action.binding.target.baseSha !== undefined };
            if (!card.report) {
              const attemptId = card.action.binding.originalAction.round.attemptId;
              const speech = db.prepare(`SELECT value_json ->> '$.body' AS body,commit_sequence,id FROM current_rows
                WHERE domain IN ('execution.finalEvidence','execution.mailSource') AND value_json ->> '$.round.attemptId'=?
                  AND (value_json ->> '$.activity.kind'='speech' OR value_json ->> '$.kind'='reply')
                  AND value_json ->> '$.activity.parentToolCallId' IS NULL
                UNION ALL SELECT m.value_json ->> '$.body',m.commit_sequence,m.id FROM current_rows c
                  JOIN current_rows m ON m.domain='conversations.message' AND m.id=c.id
                  WHERE c.domain='execution.mailContext' AND c.value_json ->> '$.round.attemptId'=?
                    AND m.value_json ->> '$.sender.kind'='role' AND m.id<>?
                ORDER BY commit_sequence DESC,id DESC LIMIT 1`).get(attemptId, attemptId, card.action.binding.mailbox.messageId);
              if (speech) card.latestSpeech = String(speech.body);
            }
            return { card };
          } catch (error) {
            if (query.request.params.actionId !== undefined && error instanceof ApprovalError &&
                error.code === 'INVALID_ARGUMENT' && error.location === 'approvalId') {
              throw { error: { code: 'NOT_FOUND', location: 'params.actionId', retry: 'correctInput', correlationId: query.request.commandId } };
            }
            throw failure(error, query.request.commandId);
          }
        }
        case 'assignments': {
          const { target, params, commandId } = query.request;
          const assignments = db.prepare(`SELECT a.value_json FROM current_rows a WHERE a.domain='assignments.assignment'
            AND (a.value_json ->> '$.origin.role.roleId' = ? OR a.value_json ->> '$.offeredTo.roleId' = ?
              OR a.id IN (SELECT id FROM current_rows WHERE domain='assignments.claim' AND value_json ->> '$.claimant.role.roleId' = ?)
              OR a.id IN (SELECT value_json ->> '$.assignmentId' FROM current_rows WHERE domain='assignments.delivery'
                AND value_json ->> '$.sender.role.roleId' = ?))
            ORDER BY a.commit_sequence,a.id`).all(target.roleId, target.roleId, target.roleId, target.roleId);
          return { assignments: assignments.map(r => JSON.parse(String(r.value_json))), position: { target, filter: params,
            watermark: watermark(db), snapshotId: commandId, connectionGeneration: 1, complete: true } };
        }
        case 'assignment': {
          const page = snapshot();
          const id = query.request.params.assignmentId;
          append(page, byKey.get('assignments.assignment', id));
          const assignment = page.rows[0]?.row.value as Assignment | undefined;
          append(page, byKey.get('assignments.claim', id));
          const matches = db.prepare("SELECT * FROM current_rows WHERE domain=? AND json_extract(value_json,'$.assignmentId')=? ORDER BY commit_sequence,id");
          for (const result of matches.iterate('assignments.delivery', id)) append(page, result);
          for (const result of matches.iterate('workspaces.worktree', id)) append(page, result);
          if (assignment) {
            const { ownerDeviceId, rootId, relativePath } = assignment.workspace;
            const byCheckout = db.prepare(`SELECT * FROM current_rows WHERE domain='workspaces.worktree'
              AND value_json ->> '$.assignmentId' IS NULL AND value_json ->> '$.checkout.workspace.ownerDeviceId'=?
              AND value_json ->> '$.checkout.workspace.rootId'=? AND value_json ->> '$.checkout.workspace.relativePath'=?`);
            for (const result of byCheckout.iterate(ownerDeviceId, rootId, relativePath)) append(page, result);
          }
          for (const item of page.rows.filter(item => item.ref.domain === 'assignments.delivery')) {
            const delivery = item.row.value as Delivery;
            append(page, byKey.get('conversations.message', delivery.mail.messageId));
            for (const ref of delivery.artifacts) {
              const artifact = byKey.get('artifacts.version', JSON.stringify([ref.holder.deviceId, ref.holder.instanceId, ref.artifactId, ref.version]));
              append(page, artifact);
              if (artifact) append(page, byKey.get('workspaces.worktree', JSON.parse(String(artifact.value_json)).worktreeId));
            }
          }
          const grants = access(query.caller);
          try { return workViews(page, source => workRecordId(db, source, grants))['assignments.read'](query.request); }
          catch (error) { throw failure(error, query.request.commandId); }
        }
      }
    } finally { db.exec('ROLLBACK'); }
  }, () => db.close());
}
