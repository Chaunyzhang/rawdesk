import { localIpcPath } from '@rawdesk/device-transport/local';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import type { PendingVendorRequest, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { FrameHeader, TreeIdentityReport, TreeOutput } from '@rawdesk/contracts/tree';
import { translateClaudeControlLine } from '@rawdesk/driver-claude/control';
import { claudeAsksOwner, parameterDigest, withdrawRequest, type AppliedConfig } from '@rawdesk/driver-claude/events';
import { denyPreToolUse, type PreToolRound, type PreToolUseHooks } from '@rawdesk/driver-claude/pre-tool';
import * as claudeReattach from '@rawdesk/driver-claude/reattach';
import type { AttachedPipe } from '@rawdesk/driver-claude/reattach';
import { claudeDriverVersion, type PermissionCall, type PermissionDecision, type SessionConfig } from '@rawdesk/driver-claude/sdk';
import { CheckpointFile, childRequestKey, claudeRequests, dropApprovedPreToolUse, dropOwnerAnswer, enqueueHarnessReport, enqueue,
  hasApprovedPreToolUse, reconcileResultUsage, saveApprovalOptions, waitingClaudeHook, type ModelUsageDifferences,
  type SessionCheckpoint } from './checkpoint.js';
import { denialText } from './subagent-text.js';
import { answeredClaudeRequest, claudeControlRequest, claudeSelfWake, moveBackgroundRequests, recordClaudeReports, reportSession,
  withdrawClaudeRequests } from './child-observations.js';
import { checkHeader } from './engine-link.js';

function pendingHook(round?: PreToolRound) {
  return round?.preToolUse?.some(hook => round.live.pendingRequests.some(req => req.vendorRequestId === hook.vendorRequestId));
}

// The old host enters io() on receipt, before the first asynchronous checkpoint/write.
// Waiting on a human decision itself never occupies this section.
export class SessionHandoff {
  private busy = 0;
  private readonly detached = new AbortController();
  get signal(): AbortSignal { return this.detached.signal; }
  private changed = Promise.withResolvers<void>();
  private readonly ended = Promise.withResolvers<void>();

  constructor(private store: CheckpointFile, private pipe: Pick<AttachedPipe, 'hasUnreadOutput' | 'detach'>) {}

  wake() {
    this.changed.resolve();
    this.changed = Promise.withResolvers<void>();
  }

  disconnect(reason: unknown) {
    if (this.signal.aborted) return;
    this.detached.abort(reason);
    this.changed.resolve();
    this.ended.resolve();
  }

  async io<T>(work: () => Promise<T>): Promise<T> {
    this.signal.throwIfAborted();
    this.busy++;
    try { return await work(); }
    finally {
      this.busy--;
      this.changed.resolve();
      this.changed = Promise.withResolvers<void>();
    }
  }

  async tryRelease(ready: () => boolean) {
    if (this.signal.aborted || this.busy || this.pipe.hasUnreadOutput() || !ready()) return false;
    this.disconnect(new Error('Session handed off'));
    await this.pipe.detach();
    return true;
  }

  async releaseAtSafePoint(prepare?: () => Promise<void>) {
    for (;;) {
      this.signal.throwIfAborted();
      const state = this.store.snapshot();
      // A held turn's callbacks wait in this host for the engine's decision; the successor could not answer them.
      if (!this.busy && !this.pipe.hasUnreadOutput() && !pendingHook(state.active) && !waitingClaudeHook(state) && !state.vendorTurn?.calls.length) {
        if (prepare) {
          await Promise.race([prepare(), this.ended.promise]);
          prepare = undefined;
          continue; // Receive callbacks during successor preparation, then recheck.
        }
        // Fence old readers/writers synchronously with the final check. Drain
        // their proxy socket before authorizing the successor's generation.
        this.disconnect(new Error('Session handed off'));
        await this.pipe.detach();
        return state;
      }
      await this.changed.promise;
    }
  }
}

// Called in the authorized replacement process. End just its sockets on detach.
export async function openAttachedPipe(sockets: string, tree: AttachedPipe['tree'], header: AttachedPipe['header']) {
  const input = createConnection(localIpcPath(sockets, 'input-ack.sock'));
  const output = createConnection(localIpcPath(sockets, 'output.sock'));
  // Write callbacks carry the error to the affected SDK session. Keep listening
  // for subsequent errors on this same socket throughout its lifetime.
  input.on('error', () => {});
  const closed = new Promise<void>(resolve => input.once('close', resolve));
  try { await Promise.all([once(input, 'connect'), once(output, 'connect')]); }
  catch (error) { input.destroy(); output.destroy(); throw error; }
  // readline can already hold another callback while the preceding frame is
  // syncing. Include those received frames in the old host's safe-point check.
  let unread = 0;
  const reader = createInterface({ input: output });
  output.once('close', () => reader.close());
  // This socket carries no reply bytes. Observe its peer's FIN even when
  // there is no write in flight; keep output open so spooled frames drain cleanly.
  input.resume();
  reader.on('line', () => unread++);
  const lines = reader[Symbol.asyncIterator]();
  async function* frames() {
    for await (const line of lines) yield JSON.parse(line) as TreeOutput;
    if (input.errored) throw input.errored;
  }
  const send = (frame: object) => new Promise<void>((ok, fail) =>
    input.write(JSON.stringify(frame) + '\n', error => error ? fail(error) : ok()));
  output.write(JSON.stringify({ kind: 'tree.challenge', tree, header: header(randomUUID()), challenge: randomUUID() }) + '\n');
  return { tree, header, output: frames(), write: send, hasUnreadOutput: () => unread > 0,
    async acknowledge(frame) {
      await send(frame);
      unread--;
    },
    async detach() {
      output.destroy();
      if (!input.destroyed) input.end();
      await closed;
      if (input.errored) throw input.errored;
    },
  } satisfies AttachedPipe;
}

interface Recovery {
  target: VendorRoundRef;
  initializeId: string;
  sequence: number;
  requests: { original: PendingVendorRequest; status: 'listed' | 'unconfirmed' | 'answered' }[];
}

type RecoveryState = SessionCheckpoint & { recovery?: Recovery };

export function reattachSession(store: CheckpointFile, verified: TreeIdentityReport,
  config: AppliedConfig & Pick<SessionConfig, 'executable' | 'model' | 'systemPrompt'>,
  pipe: AttachedPipe, ports: {
    hooks: PreToolUseHooks;
    opening?(): AppliedConfig['opening'];
    // Holds a line of a turn the CLI started on its own until the engine decides on it.
    hold?(state: SessionCheckpoint, line: string, sequence: number, observedAtMs: number): boolean;
    // A callback of a held turn waits until its line is replayed on a round or on the ended round.
    whileHeld?(toolUseId: string, signal: AbortSignal): Promise<void>;
    decide(target: VendorRoundRef, call: PermissionCall): Promise<PermissionDecision>;
    modelUsageDifferences: ModelUsageDifferences;
    flush(): void;
  }) {
  const initial = store.snapshot();
  const target = initial.active?.live.target;
  if (!verified.agent || !isDeepStrictEqual(verified.tree, initial.tree) || !isDeepStrictEqual(pipe.tree, initial.tree) ||
      !isDeepStrictEqual(config.tree, initial.tree) || config.driverVersion !== claudeDriverVersion ||
      (target && (!isDeepStrictEqual(verified.activeRound, target.round) || target.vendorSessionId !== initial.vendorSessionId ||
        target.vendorConnectionGeneration !== initial.vendorConnectionGeneration))) throw new Error('Original live tree or round mismatch');

  const inherited = initial.active?.live.pendingRequests ?? [];
  const oldHooks = (initial.active as PreToolRound | undefined)?.preToolUse ?? [];
  // A subagent's unanswered PreToolUse lost its SDK callback with the old host, even after its round ended.
  const childHooks = claudeRequests(initial).filter(([, entry]) => entry.kind === 'claudePreToolUse' && entry.state === 'waiting');
  const lostHookIds = new Set([...oldHooks.map(hook => hook.vendorRequestId), ...childHooks.map(([, entry]) => entry.vendorRequestId)]);
  const lostTools = new Set([...inherited.filter(req => lostHookIds.has(req.vendorRequestId)).map(req => req.toolCallId),
    ...childHooks.map(([, entry]) => entry.toolCallId)]);
  // Only callbacks the old host recorded are reconciled against the CLI's initialize reply.
  const inheritedChild = new Set(claudeRequests(initial).map(([key]) => key));
  const deciding = new Set<string>();
  const handoff = new SessionHandoff(store, pipe);
  function current(call: PermissionCall) {
    const state: RecoveryState = store.snapshot();
    const child = claudeRequests(state).find(([, entry]) => entry.kind === 'claudeCanUseTool' && entry.state === 'waiting' &&
      entry.vendorRequestId === call.requestId)?.[1];
    if (child) return !call.signal.aborted && child.toolCallId === call.toolUseId &&
      child.parameterDigest === parameterDigest(call.tool, call.input) ? child.target : undefined;
    const live = state.active?.live;
    if (!live || call.signal.aborted || !live.pendingRequests.some(req => req.vendorRequestId === call.requestId &&
        req.toolCallId === call.toolUseId && req.parameterDigest === parameterDigest(call.tool, call.input))) return;
    if (isDeepStrictEqual(live.target, target) && inherited.some(req => req.vendorRequestId === call.requestId)) {
      if (!state.recovery || state.recovery.initializeId !== thisInitialize ||
          !state.recovery.requests.some(r => r.original.vendorRequestId === call.requestId && r.status === 'listed')) return;
    }
    return live.target;
  }
  let thisInitialize: string | undefined;
  const sdk = claudeReattach.attachClaude(config, initial.vendorSessionId, pipe, {
    hooks: { PreToolUse: [{ ...ports.hooks.PreToolUse[0], hooks: ports.hooks.PreToolUse[0].hooks.map(hook =>
      async (input, toolId, context) => {
        try {
          if (input.hook_event_name === 'PreToolUse' && input.session_id === initial.vendorSessionId && lostTools.has(input.tool_use_id)) {
            return denyPreToolUse('无法核实本次审批，未执行。');
          }
          return await hook(input, toolId, context);
        } catch {
          return denyPreToolUse('无法核实本次审批，未执行。');
        }
      }),
    }] }, io: work => handoff.io(work), disconnected: reason => handoff.disconnect(reason),
    async permission(call) {
      call = { ...call, signal: AbortSignal.any([call.signal, handoff.signal]) };
      await ports.whileHeld?.(call.toolUseId, call.signal);
      // A can_use_tool the host refused at record time: answer it, so answered() clears it.
      const refused = claudeRequests(store.snapshot()).find(([, entry]) => entry.kind === 'claudeCanUseTool' &&
        entry.state === 'denied' && entry.vendorRequestId === call.requestId)?.[1];
      if (refused && refused.toolCallId === call.toolUseId && refused.parameterDigest === parameterDigest(call.tool, call.input))
        return { behavior: 'deny', message: denialText(refused.reason ?? 'parentEnded') };
      const original = current(call);
      if (!original || deciding.has(call.requestId)) return null;
      deciding.add(call.requestId);
      try {
        const decision = await ports.decide(original, call);
        // Keep the claim until the serialized SDK reply has left this writer.
        if (isDeepStrictEqual(original, current(call))) return decision;
        deciding.delete(call.requestId);
        return null;
      } catch (error) {
        deciding.delete(call.requestId);
        if (!isDeepStrictEqual(original, current(call))) return null;
        throw error;
      }
    },
    async record(frame, initializeId) {
      checkHeader(frame.header, pipe.header(frame.header.requestId));
      if (!isDeepStrictEqual(frame.tree, initial.tree)) throw new Error('Unexpected output tree');
      const lines = await store.update((state: RecoveryState) => {
        if (frame.sequence <= state.contiguousThrough) return [];
        if (frame.sequence !== state.contiguousThrough + 1) throw new Error('Non-contiguous tree output');
        state.contiguousThrough = frame.sequence;
        if (frame.stream !== 'stdout') return [];
        const bytes = Buffer.concat([Buffer.from(state.partialLine, 'base64'), Buffer.from(frame.bytesBase64, 'base64')]);
        const end = bytes.lastIndexOf(10) + 1;
        state.partialLine = bytes.subarray(end).toString('base64');
        const lines = bytes.toString('utf8', 0, end).split('\n').filter(line => line.trim());
        for (const line of lines) {
          const msg = JSON.parse(line);
          const round = state.active;
          const opening = ports.opening?.();
          const observedAtMs = Date.now();
          // The CLI's reply to this host's initialize is the recovery's own, never part of a held turn.
          if (msg.type !== 'control_response' && ports.hold?.(state, line, frame.sequence, observedAtMs)) continue;
          const asks = claudeAsksOwner(config.permissionMode);
          if (claudeControlRequest(state, msg, observedAtMs, reportSession(state, opening?.session), asks)) continue;
          const turn = state.selfWake?.turn?.id;
          const baseConfig = opening ? { ...config, opening,
            accountState: (fact: Omit<import('@rawdesk/contracts/driver').AccountReport, 'header'>) => enqueueHarnessReport(state, fact) } : config;
          const applied = round ? { ...baseConfig, ownerApproved: (toolCallId: string, digest: string) =>
            hasApprovedPreToolUse(state, round.live.target.round.attemptId, toolCallId, digest) } : baseConfig;
          const reports = translateClaudeControlLine(round, applied, line, frame.sequence, observedAtMs,
            round ? reading => reconcileResultUsage(state, round.live.consumptionId, reading, ports.modelUsageDifferences) : undefined, state);
          for (const report of reports) {
            if (report.kind === 'driver.approvalPending' && report.options?.length) {
              saveApprovalOptions(state, childRequestKey(report.target, report.vendorRequestId), report.options);
            }
          }
          if (reports.some(report => report.kind === 'driver.terminal')) moveBackgroundRequests(state, opening?.session, asks);
          recordClaudeReports(state, reports, line, frame.sequence, opening?.session);
          if (reports.some(report => report.kind === 'driver.terminal')) delete state.active;
          if (!round) claudeSelfWake(state, line, turn, frame.sequence, observedAtMs, ports.modelUsageDifferences, opening?.session);
          if (msg.type === 'control_response') {
            const listed = claudeReattach.listedPermissions(msg, initializeId);
            if (listed && initializeId) {
              // Only the old host's callbacks. The CLI lists only can_use_tool, so an inherited one stays
              // while it is listed. An unanswered PreToolUse ended with the old host. An answered (admitted)
              // one stays for its can_use_tool, which may come after this reply; its tool result, the
              // subagent's end or a cancel clears it.
              const inheritedNow = new Set(claudeRequests(state).filter(([key]) => inheritedChild.has(key)).map(([, entry]) => entry));
              withdrawClaudeRequests(state, 'disconnected', entry => inheritedNow.has(entry) && (entry.kind === 'claudeCanUseTool'
                ? !listed.some(req => req.vendorRequestId === entry.vendorRequestId && req.toolCallId === entry.toolCallId &&
                  req.parameterDigest === entry.parameterDigest)
                : entry.state !== 'admitted'));
            }
            if (listed && initializeId && target) {
              // The CLI can cancel the orphan or end its round before replying
              // to initialize. Its original ID still belongs in the recovery record.
              const originalRound = state.active && isDeepStrictEqual(state.active.live.target, target) ? state.active : undefined;
              state.recovery = { target, initializeId, sequence: frame.sequence, requests: inherited.map(original => ({
                original, status: !lostHookIds.has(original.vendorRequestId) &&
                  originalRound?.live.pendingRequests.some(req => isDeepStrictEqual(req, original)) &&
                  listed.filter(req => req.vendorRequestId === original.vendorRequestId).length === 1 &&
                  listed.some(req => isDeepStrictEqual(req, original)) ? 'listed' : 'unconfirmed',
              })) };
              if (originalRound) {
                for (const { original, status } of state.recovery.requests) {
                  if (status === 'unconfirmed') {
                    enqueue(state, withdrawRequest(originalRound, original.vendorRequestId, 'disconnected'));
                    dropOwnerAnswer(state, childRequestKey(originalRound.live.target, original.vendorRequestId));
                  }
                }
                const hooks = originalRound as PreToolRound;
                if (hooks.preToolUse) hooks.preToolUse = hooks.preToolUse.filter(hook => !lostHookIds.has(hook.vendorRequestId));
              }
            }
          }
        }
        return lines;
      });
      thisInitialize = initializeId;
      ports.flush();
      return lines;
    },
    async answered(id, ok) {
      await store.update((state: RecoveryState) => {
        answeredClaudeRequest(state, id, ok);
        const round = state.active;
        if (!round) return;
        const { live } = round;
        const removed = live.pendingRequests.find(req => req.vendorRequestId === id);
        if (ok) live.pendingRequests = live.pendingRequests.filter(req => req.vendorRequestId !== id);
        else enqueue(state, withdrawRequest(round, id, 'disconnected'));
        dropOwnerAnswer(state, childRequestKey(live.target, id));
        if (removed) dropApprovedPreToolUse(state, item => item.attemptId === live.target.round.attemptId &&
          item.toolCallId === removed.toolCallId);
        const match = state.recovery?.requests.find(r => r.original.vendorRequestId === id);
        if (match?.status === 'listed' && isDeepStrictEqual(live.target, state.recovery?.target)) {
          match.status = ok ? 'answered' : 'unconfirmed';
        }
      });
      deciding.delete(id);
      ports.flush();
    },
  });
  return { ...sdk, handoff };
}
