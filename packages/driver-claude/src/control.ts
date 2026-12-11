import type { UUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { SDKControlResponse, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Message } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import { modelSourceId } from '@rawdesk/contracts/round';
import { activityOwner, observeActivity, type ActivityOwners } from './activity.js';
export type { ActivityOwners };
import { assistantUsage, claudeInputEcho, claudeReceivedPrompt, translateLine, translateMessage, type ClaudeOutputRecord, type ClaudeRound, type RoundReport } from './events.js';
import { claudeContent, type startClaude } from './sdk.js';

// Bind HostedSession.handle(connection, header, target) at the authenticated endpoint.
// Its methods recheck the same attempt immediately before touching the SDK.
type MailHandleFor = (header: D.FrameHeader, target: D.VendorRoundRef) => Pick<ReturnType<typeof startClaude>, 'send'>;
type HostCheckpoint = { update<T>(change: (state: { active?: ClaudeRound }) => T): Promise<T> };
type InputBatch = {
  promptId: UUID;
  target: D.VendorRoundRef;
  inputs: Pick<Message, 'messageId' | 'body' | 'sender' | 'conversationId' | 'attachments'>[];
};

// media: the inputs as the Agent should read them (attachments with read-only paths) and the images to show.
export async function sendClaudeMail(store: HostCheckpoint, handleFor: MailHandleFor, header: D.FrameHeader, batch: InputBatch,
  media?: D.PreparedInputs) {
  const [first, ...rest] = batch.inputs;
  if (!first) throw new Error('Empty intervention batch');
  const shown = (media?.inputs ?? batch.inputs) as InputBatch['inputs'];
  const body = claudeContent('以下为轮中来信。\n' + JSON.stringify(shown.map(input => ({
    ...input, ...(input.sender.kind === 'owner' && { priority: '老板，优先' }),
  }))), media?.images);
  const handle = handleFor(header, batch.target);
  const messageIds: [string, ...string[]] = [first.messageId, ...rest.map(i => i.messageId)];
  if (await store.update(state => registerClaudeBatch(state.active, batch.target, batch.promptId, messageIds)))
    handle.send(batch.promptId, body);
}

// The caller supplies the host's original attempt at this output sequence and the
// committed batch. Only a replayed user record or an explicit reply echo names the input.
export function claudeMailEvidence(target: D.VendorRoundRef, batch: Pick<InputBatch, 'target' | 'promptId'> &
  { messageIds: [string, ...string[]] }, msg: SDKMessage): Omit<D.InputConsumed, 'header'> | Omit<D.VendorAccepted, 'header'> | undefined {
  if (!isDeepStrictEqual(target, batch.target) || msg.session_id !== target.vendorSessionId || !msg.uuid) return;
  const fields = { target, vendorRequestId: batch.promptId, evidenceRef: target.vendorSessionId + '/' + msg.uuid,
    messageIds: batch.messageIds };
  if (claudeReceivedPrompt(msg, batch.promptId))
    return { ...fields, kind: 'driver.accepted' };
  if (claudeInputEcho(msg, batch.promptId))
    return { ...fields, kind: 'driver.consumed' };
}

type BatchProgress = { promptId: UUID; messageIds: [string, ...string[]]; accepted?: true; consumed?: true; finished?: true;
  queue?: 'stillQueued' | 'cancelled' | 'unconfirmed' };
type Terminal = Extract<RoundReport, { kind: 'driver.terminal' }>;
type MailProgress = {
  batches: BatchProgress[];
  originalFinished: boolean;
  results: Terminal[];
  modelDeltas?: D.UsageReading[][];
  // A turn the CLI started itself on a task notification ran before this attempt's input.
  joined?: true;
};

// The CLI can start a turn of its own on a background task's notification.
// Its frames carry no input UUID. Kept in the host checkpoint with the raw cursor.
export interface SelfWake {
  // The last attempt that ended on this connection. Speech of a turn with no attempt is recorded here.
  parent?: { target: D.VendorRoundRef; consumptionId: string };
  // Notifications not yet taken by a turn of the CLI's own, by run (or task) ID.
  pending?: string[];
  // Recently taken notifications. A repeat of one of them is not a new notification.
  done?: string[];
  // The background task each pending notification reports, by the same key.
  tasks?: Record<string, string>;
  // The CLI's own turn in progress. joined names the attempt it ran on before that attempt's input.
  // adopted names the attempt the engine opened for this turn.
  turn?: { id: string; keys: string[]; joined?: string; adopted?: string;
    declined?: 'treeChanged' | 'roleChanged' | 'handoff' | 'openFailed' };
}
type WakeSession = Pick<D.VendorRoundRef, 'vendorSessionId' | 'vendorConnectionGeneration'> &
  { activityOwners?: ActivityOwners; selfWake?: SelfWake };

type Frame = ClaudeOutputRecord | SDKControlResponse;
function originKey(msg: Frame): string | undefined | null {
  if (msg.type !== 'user' || !('origin' in msg) || msg.origin?.kind !== 'task-notification') return;
  return msg.origin.runId ?? null;
}

// Count each notification once, whether the CLI shows its task event, its origin frame or both.
function noteNotification(wake: SelfWake, msg: Frame) {
  const task = msg.type === 'system' && msg.subtype === 'task_notification' ? msg : undefined;
  const key = task ? task.run_id ?? task.task_id : originKey(msg);
  if (key && !wake.pending?.includes(key) && !wake.done?.includes(key)) (wake.pending ??= []).push(key);
  if (key && task?.task_id && !wake.done?.includes(key)) (wake.tasks ??= {})[key] = task.task_id;
  // Only the turn's own origin frame says which notification it took.
  const origin = originKey(msg);
  if (origin && wake.turn && !wake.turn.keys.includes(origin)) wake.turn.keys.push(origin);
}

// The first frame of a turn the CLI starts on its own while no attempt is open on this connection.
// Returns the turn's ID and the notifications its frame names, before the frame is translated.
export function selfTurnStart(session: WakeSession, line: string): { id: string; keys: string[] } | undefined {
  const msg: Frame = JSON.parse(line);
  if (msg.type === 'control_request' || msg.type === 'control_cancel_request' || msg.type === 'control_response') return;
  const wake = session.selfWake;
  if (!wake?.parent || wake.turn || msg.session_id !== session.vendorSessionId || !msg.uuid) return;
  if (activityOwner(msg, session.activityOwners) || !mainContent(msg)) return;
  const key = originKey(msg);
  // A frame that names an input belongs to the round that sent it, not to a turn of the CLI's own.
  if (numbered(msg) && key === undefined) return;
  return { id: msg.session_id + '/' + msg.uuid, keys: key ? [key] : [] };
}

function closeTurn(wake: SelfWake) {
  const turn = wake.turn;
  if (!turn) return;
  delete wake.turn;
  const taken = turn.keys.length ? turn.keys : wake.pending?.slice(0, 1) ?? [];
  const pending = wake.pending?.filter(key => !taken.includes(key));
  if (pending?.length) wake.pending = pending;
  else delete wake.pending;
  wake.done = [...(wake.done ?? []), ...taken].slice(-32);
  if (wake.tasks) {
    for (const key of Object.keys(wake.tasks)) if (!wake.pending?.includes(key)) delete wake.tasks[key];
    if (!Object.keys(wake.tasks).length) delete wake.tasks;
  }
}

// The notifications a turn the CLI starts on its own answers: the ones its origin frame names, else the oldest pending one.
export function selfTurnCause(wake: SelfWake | undefined, keys: string[]) {
  const runIds = keys.length ? keys : wake?.pending?.slice(0, 1) ?? [];
  return { runIds, taskIds: runIds.flatMap(key => wake?.tasks?.[key] ? [wake.tasks[key]] : []) };
}

const numbered = (msg: Frame) => ('user_message_uuid' in msg && !!msg.user_message_uuid) ||
  ('user_message_uuids' in msg && !!msg.user_message_uuids?.length);

// Main-line content: what the main loop says or does, not a subagent's frame or a control message.
function mainContent(msg: Frame) {
  if ('parent_tool_use_id' in msg && msg.parent_tool_use_id) return false;
  if (msg.type === 'assistant') return true;
  // The wire also carries keep-alive pings, which the SDK declaration omits.
  if (msg.type === 'stream_event') return (msg.event.type as string) !== 'ping';
  if (msg.type !== 'user' || ('isReplay' in msg && msg.isReplay)) return false;
  return originKey(msg) !== undefined || (Array.isArray(msg.message?.content) && msg.message.content.some(block => block.type === 'tool_result'));
}
// ownInput: a main-line frame already named this attempt's input, so later unnumbered frames
// (such as stream deltas) belong to it and not to a turn of the CLI's own.
type ActiveRound = ClaudeRound & { interventionMail?: MailProgress; ownInput?: true };

// Persist in the host's active attempt before putting the UUID into the SDK queue.
// The checkpoint serializes registration with processing a result and removing active.
function registerClaudeBatch(round: ActiveRound | undefined, target: D.VendorRoundRef,
  promptId: UUID, messageIds: [string, ...string[]]) {
  if (!round || !isDeepStrictEqual(round.live.target, target)) throw new Error('Vendor round is no longer live');
  // A host still using the open-only translator must never enqueue an async
  // input: that host would delete this attempt at the first vendor result.
  const mail = round.interventionMail;
  if (!mail) throw new Error('Host has not registered in-round input tracking');
  const previous = mail.batches.find(batch => batch.promptId === promptId);
  if (previous) {
    if (!isDeepStrictEqual(previous.messageIds, messageIds)) throw new Error('Conflicting Claude input batch');
    return false;
  }
  mail.batches.push({ promptId, messageIds });
  return true;
}

function combinedTerminal(results: Terminal[]): Terminal {
  const last = results[results.length - 1]!;
  if (results.length === 1) return last;
  const outcome = results.find(r => r.state === 'failed') ?? results.find(r => r.state === 'interrupted') ?? last;
  const { reading: subtotal, finalText, ...terminal } = outcome;
  const texts = results.flatMap(r => r.finalText === undefined ? [] : [r.finalText]);
  const combined: Terminal = { ...terminal, ...(texts.length && { finalText: texts.join('\n\n') }) };
  // A per-turn fallback subtotal can settle the whole attempt only when
  // all turns measured the same model.
  if (subtotal && results.every(r => r.reading?.model === subtotal.model)) {
    const tokens: D.TokenUsage = {};
    for (const key of Object.keys(subtotal.tokens) as (keyof D.TokenUsage)[]) {
      if (results.every(r => r.reading!.tokens[key] !== undefined))
        tokens[key] = results.reduce((sum, r) => sum + r.reading!.tokens[key]!, 0);
    }
    combined.reading = { ...subtotal, tokens };
  }
  return combined;
}

export function claudeControlResponse(msg: SDKControlResponse,
  session: Pick<D.VendorRoundRef, 'vendorSessionId' | 'vendorConnectionGeneration'>, sequence: number): Omit<D.ControlResponse, 'header'> {
  const { vendorSessionId, vendorConnectionGeneration } = session;
  return { kind: 'driver.controlResponse', vendorSessionId, vendorConnectionGeneration, vendorRequestId: msg.response.request_id,
    sourceSequence: sequence, subtype: msg.response.subtype };
}

function queueActivity(target: D.VendorRoundRef, sourceRef: string, body: object): RoundReport {
  return { kind: 'driver.activity', target, sourceRef, activity: { kind: 'interrupt' }, body: JSON.stringify(body) };
}

function readInterruptedQueue(round: ActiveRound, msg: SDKControlResponse): RoundReport[] {
  const mail = round.interventionMail;
  const reply = msg.response;
  if (!mail || reply.subtype !== 'success') return [];
  // The tree proxy writes the interrupt directly. The CLI names the affected
  // batches by UUID, so the host can correlate the receipt from stdout alone.
  const raw = reply.response;
  const queued = new Set(Array.isArray(raw?.still_queued) ? raw.still_queued : []);
  const cancelled = new Set(Array.isArray(raw?.cancelled) ? raw.cancelled : []);
  const inputs = [];
  for (const batch of mail.batches) {
    if (batch.finished) continue;
    if (cancelled.has(batch.promptId)) {
      batch.queue = 'cancelled';
      batch.finished = true;
    } else if (queued.has(batch.promptId)) {
      batch.queue = 'stillQueued';
    } else continue;
    inputs.push({ promptId: batch.promptId, messageIds: batch.messageIds, state: batch.queue });
  }
  // A joined turn of the CLI's own already ran. A cancelled original input ends with its result.
  const finishing = mail.joined && !mail.originalFinished && cancelled.has(round.promptId);
  if (finishing) mail.originalFinished = true;
  if (!inputs.length) return finishing ? finishClaudeMail(round, mail) : [];
  const { target } = round.live;
  return [queueActivity(target, target.vendorSessionId + '/' + reply.request_id + '/queue', {
    requestId: reply.request_id, inputs,
  }), ...finishClaudeMail(round, mail)];
}

function finishClaudeMail(round: ActiveRound, mail: MailProgress): RoundReport[] {
  if (!mail.originalFinished || !mail.results.length || mail.batches.some(b => !b.finished)) return [];
  const totals = new Map<string, { reading: D.UsageReading; sources: string[] }>();
  // A model total replaces the budget's in-flight reading. It must span all
  // of the results on this attempt, or the in-flight readings stay in force.
  const deltas = mail.modelDeltas ?? [];
  if (deltas.length === mail.results.length && deltas.every(readings => readings.length)) {
    for (const readings of deltas) {
      for (const reading of readings) {
        const prior = totals.get(reading.model);
        const tokens = { ...reading.tokens };
        if (prior) {
          for (const key of Object.keys(tokens) as (keyof D.TokenUsage)[]) {
            const count = prior.reading.tokens[key];
            if (count === undefined) delete tokens[key];
            else tokens[key] = count + tokens[key]!;
          }
        }
        totals.set(reading.model, {
          reading: { ...reading, tokens, sourceId: modelSourceId(reading.consumptionId, reading.model) },
          sources: [...(prior?.sources ?? []), reading.basis.sourceRef],
        });
      }
    }
  }
  const reports: RoundReport[] = [];
  for (const { reading, sources } of totals.values()) {
    if (!Object.keys(reading.tokens).length) continue;
    const sourceRef = sources.length === 1 ? sources[0]! : JSON.stringify(sources);
    reports.push({ kind: 'driver.usage', target: round.live.target, reading: { ...reading, basis: { ...reading.basis, sourceRef } } });
  }
  reports.push(combinedTerminal(mail.results));
  return reports;
}

// Use in the host's existing raw-sequence checkpoint, before enqueue and active removal.
// Advance the adjacent usage baseline for every result. Publish one model total
// per attempt after every registered input settles.
export function translateClaudeControlLine(round: ActiveRound | undefined, config: Parameters<typeof translateLine>[1],
  line: string, sequence: number, observedAtMs: number, resultReadings?: Parameters<typeof translateLine>[5],
  session: WakeSession | undefined = round && { vendorSessionId: round.live.target.vendorSessionId, vendorConnectionGeneration: round.live.target.vendorConnectionGeneration }): RoundReport[] {
  const msg: Frame = JSON.parse(line);
  const reports = translateFrame(round, config, msg, sequence, observedAtMs, resultReadings, session);
  // The ended attempt keeps any later speech of the CLI's own turn on this connection.
  if (round && session && reports.some(r => r.kind === 'driver.terminal' && isDeepStrictEqual(r.target, round.live.target))) {
    const wake = session.selfWake ??= {};
    const attemptId = round.live.target.round.attemptId;
    if (wake.turn?.joined === attemptId || wake.turn?.adopted === attemptId) closeTurn(wake);
    wake.parent = { target: round.live.target, consumptionId: round.live.consumptionId };
  }
  return reports;
}

function translateFrame(round: ActiveRound | undefined, config: Parameters<typeof translateLine>[1],
  msg: Frame, sequence: number, observedAtMs: number, resultReadings: Parameters<typeof translateLine>[5],
  session: WakeSession | undefined): RoundReport[] {
  if (msg.type === 'control_response') return session ? [
    claudeControlResponse(msg, session, sequence), ...(round ? readInterruptedQueue(round, msg) : []),
  ] : [];
  const owners = session && (session.activityOwners ??= { calls: {}, tasks: {} });
  let closingJoined = false;
  if (msg.type !== 'control_request' && msg.type !== 'control_cancel_request') {
    if (!session || msg.session_id !== session.vendorSessionId || !msg.uuid) return [];
    if (session.selfWake || msg.type === 'system' && msg.subtype === 'task_notification' || originKey(msg) !== undefined)
      noteNotification(session.selfWake ??= {}, msg);
    const owner = activityOwner(msg, owners);
    const main = !owner && mainContent(msg);
    if (!round) {
      const parent = session.selfWake?.parent;
      // No attempt is open: the main loop runs a turn of its own. Its speech and tools stay on the ended attempt.
      if (parent && !owner && (main || msg.type === 'result') && (!('parent_tool_use_id' in msg) || !msg.parent_tool_use_id)) {
        const wake = session.selfWake!;
        if (msg.type === 'result') closeTurn(wake);
        else wake.turn ??= { id: msg.session_id + '/' + msg.uuid, keys: originKey(msg) ? [originKey(msg)!] : [] };
        return msg.type === 'result' ? [] : observeActivity(msg, sequence, parent.target, owners);
      }
    }
    if (!round || (owner && owner.round.attemptId !== round.live.target.round.attemptId)) {
      const reports: RoundReport[] = observeActivity(msg, sequence, owner, owners);
      if (round && msg.type === 'assistant') reports.push(...assistantUsage(round, msg, sequence, observedAtMs));
      return reports;
    }
    const wake = session.selfWake;
    const attemptId = round.live.target.round.attemptId;
    if (!owner && (!('parent_tool_use_id' in msg) || !msg.parent_tool_use_id) &&
        (('user_message_uuid' in msg && msg.user_message_uuid === round.promptId) ||
         ('user_message_uuids' in msg && !!msg.user_message_uuids?.includes(round.promptId)))) round.ownInput = true;
    if (wake?.turn && !wake.turn.joined && !wake.turn.adopted) {
      // The CLI's own turn was still running when this attempt opened. Its remaining frames precede this input.
      wake.turn.joined = attemptId;
      (round.interventionMail ??= { batches: [], originalFinished: false, results: [] }).joined = true;
    } else if (wake && !wake.turn && !round.consumed && !round.ownInput && (wake.pending?.length || originKey(msg) !== undefined) &&
        main && !numbered(msg)) {
      wake.turn = { id: msg.session_id + '/' + msg.uuid, keys: originKey(msg) ? [originKey(msg)!] : [], joined: attemptId };
      (round.interventionMail ??= { batches: [], originalFinished: false, results: [] }).joined = true;
    }
    closingJoined = wake?.turn?.joined === attemptId && msg.type === 'result' && !numbered(msg);
  }
  if (msg.type === 'control_request') {
    const req = msg.request;
    const toolCallId = req.subtype === 'can_use_tool' ? req.tool_use_id :
      req.subtype === 'hook_callback' && req.input?.hook_event_name === 'PreToolUse' ? req.input.tool_use_id : undefined;
    const call = toolCallId ? owners?.calls['/' + toolCallId] : undefined;
    if (toolCallId && call && !isDeepStrictEqual(call.target, round?.live.target)) {
      const vendorRequestId = msg.request_id;
      return [{ kind: 'driver.activity', target: call.target, sourceRef: call.target.vendorSessionId + '/' + vendorRequestId + '/approval',
        activity: { kind: 'approval', toolCallId, toolName: call.name },
        body: JSON.stringify({ vendorRequestId, reason: '原尝试已结束，请求未交老板，宿主按不匹配拒绝。' }) }];
    }
  }
  if (!round) return [];
  const mail = round.interventionMail ??= { batches: [], originalFinished: false, results: [] };
  if (!mail.batches.length && !mail.joined) return translateLine(round, config, msg, sequence, observedAtMs, resultReadings, owners);
  if (!('uuid' in msg) || !msg.uuid || msg.session_id !== round.live.target.vendorSessionId)
    return translateLine(round, config, msg, sequence, observedAtMs, resultReadings, owners);
  const echoes = new Set<string>('user_message_uuids' in msg ? msg.user_message_uuids : []);
  if ('user_message_uuid' in msg && msg.user_message_uuid) echoes.add(msg.user_message_uuid);
  const original = echoes.has(round.promptId);
  const own = mail.batches.filter(b => echoes.has(b.promptId) || msg.type === 'user' && b.promptId === msg.uuid);
  const reports: RoundReport[] = [];
  for (const batch of own) {
    const evidence = claudeMailEvidence(round.live.target, { ...batch, target: round.live.target }, msg);
    if (evidence?.kind === 'driver.consumed') {
      if (!batch.consumed) reports.push(evidence);
      batch.consumed = true;
    } else if (evidence && !batch.accepted && !batch.consumed) {
      reports.push(evidence);
      batch.accepted = true;
    }
    if (echoes.has(batch.promptId) && msg.type === 'result') batch.finished = true;
  }
  // The batch echoes above belong to an admitted input on this exact attempt.
  // Task-9 may translate its tools and usage but must not attribute its echo to
  // the initial open prompt (the first prompt has its own consumption receipt).
  if (own.length && !original) {
    if ('user_message_uuid' in msg) delete msg.user_message_uuid;
    if ('user_message_uuids' in msg) delete msg.user_message_uuids;
  }
  let deltas: D.UsageReading[] = [];
  const frames = translateMessage(round, config, msg, sequence, observedAtMs, snapshot => {
    deltas = resultReadings?.(snapshot) ?? [];
    return [];
  }, owners);
  for (const frame of frames) {
    if (frame.kind !== 'driver.terminal') {
      if (frame.kind !== 'driver.roundOpenedV2' || !mail.results.length) reports.push(frame);
      continue;
    }
    if (original || !echoes.size && !mail.results.length && !closingJoined) mail.originalFinished = true;
    if (closingJoined) {
      closeTurn(session!.selfWake!);
      // Interrupted before the original input ran: no later result will name it.
      if (frame.state === 'interrupted' && msg.type === 'result' && msg.queued_turn_count === 0) mail.originalFinished = true;
    }
    if (frame.state === 'interrupted') {
      const pending = mail.batches.filter(batch => !batch.finished);
      for (const batch of pending) batch.queue ??= 'unconfirmed';
      if (pending.length) reports.push(queueActivity(round.live.target, frame.sourceRef + '/queue', {
        inputs: pending.map(({ promptId, messageIds, queue }) => ({ promptId, messageIds, state: queue })),
        ...(msg.type === 'result' && msg.queued_turn_count !== undefined && { queuedTurnCount: msg.queued_turn_count }),
      }));
    }
    mail.results.push(frame);
    (mail.modelDeltas ??= []).push(deltas);
    reports.push(...finishClaudeMail(round, mail));
  }
  return reports;
}
