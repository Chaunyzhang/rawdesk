import { isDeepStrictEqual } from 'node:util';
import { isDirectRawdeskBash } from '@rawdesk/contracts/base';
import type { ActionBinding, ApprovalCard, ApprovalConsumption, CoverageObservation, VendorInvocation } from '@rawdesk/contracts/approval';
import { getValidator } from '@rawdesk/contracts/approval/validate';
import { parameterDigest, withdrawRequest } from '@rawdesk/driver-claude/events';
import { allowPreToolUse, denyPreToolUse, preToolUseHooks, wrapperInput, type PreToolCall, type PreToolDecision,
  type PreToolRound, type PreToolUseHooks } from '@rawdesk/driver-claude/pre-tool';
import { claudeRequests, dropChildRequest, enqueue, recordApprovedPreToolUse, type CheckpointFile, type ClaudeChildRequest, type SessionCheckpoint } from './checkpoint.js';
import { answerClaudeHook, denialActivity } from './child-observations.js';
import { denialText, isDenyCode, type DenyCode } from './subagent-text.js';

const expiredReason = '审批已过期，未执行；需要时可再次调用发起新审批';
const observation = {
  path: 'preToolUse', sdkVersion: '0.3.316', programVersion: '2.1.316', authMode: '默认登录',
  hostVersion: '实验 host.mjs / Node.js 24.22.1 / Darwin 25.5.0 arm64',
  testedAtMs: Date.parse('2026-12-02T20:00:53Z'),
  evidenceRef: 'docs/architecture/EXTERNAL_SERVICES.md#claude-不可逆拦截的实测范围',
} as const;
const slice5Observation = { path: 'preToolUse', sdkVersion: '0.3.316', programVersion: '2.1.316', authMode: 'claude.ai 登录',
  hostVersion: 'RawDesk 9bbcbe2 driver-host / Rust tree-proxy / macOS', testedAtMs: Date.parse('2026-12-03T10:47:28Z'),
  evidenceRef: 'docs/architecture/EXTERNAL_SERVICES.md#slice-5-真实验收' } as const;

export const claudePreToolCoverage: CoverageObservation[] = [
  { ...observation, outcome: 'passedThrough', scope: '直连，显式 allow、本地 allow 命中且答 {}，两次标记均出现。' },
  { ...observation, outcome: 'intercepted', scope: '直连，显式拒绝、捕获异常后拒绝、5 秒超时、宿主强杀和控制流断连，各项均无标记。' },
  { ...observation, outcome: 'passedThrough', scope: '直连实验宿主的裸回调抛错和非法答复均产生标记。' },
  { ...slice5Observation, outcome: 'passedThrough', scope: '清单外的 Bash touch 在原岗执行并写出标记。' },
  { ...slice5Observation, outcome: 'intercepted', scope: '三次受管 gh 合并均在原 Bash 执行前开卡。驳回原因逐字返回，待批时 head 改变使原卡失效，批准的原调用进入包装程序。' },
  { ...observation, hostVersion: 'RawDesk Task-25 driver-host / Rust tree-proxy', outcome: 'intercepted',
    testedAtMs: Date.parse('2026-12-03'),
    scope: '强杀旧宿主后，新宿主经树代理重新 initialize，CLI 发出 control_cancel_request，以 is_error 收束，工具不执行。原请求按原号记为未确认，重调需要重新审批。计划回收时旧宿主保留待答回调，原请求按原号续答。' },
];

export interface ClaudeToolAction {
  actionId: string;
  request: VendorInvocation;
  cwd: string;
  tool: string;
  input: Record<string, unknown>;
  parameterDigest: string;
  deadlineMs: number;
  coverage: CoverageObservation[];
  // A background subagent's call after, or alongside, its own round.
  child?: true;
}

// Use these fields on Task-21's LiveManagedAction for every entry to this invocation.
export function claudeActionBinding(action: ClaudeToolAction, expiresAtMs = action.deadlineMs) {
  return { actionId: action.actionId, request: action.request, parameterDigest: action.parameterDigest,
    expiresAtMs: Math.min(expiresAtMs, action.deadlineMs) };
}

// The world writer resolves canonical parameters. Its Task-21/22 ledger returns
// dispatch only from the transaction that actually consumed the owner's decision.
export type ClaudeDispatch = { binding: ActionBinding; consumption: ApprovalConsumption };
export type ClaudeAdmission = { kind: 'unlisted' } | { kind: 'conflict' } | { kind: 'card'; card: ApprovalCard } |
  { kind: 'dispatch'; dispatch: ClaudeDispatch } | { kind: 'denied'; reason: DenyCode };
type Admit = (action: ClaudeToolAction, signal: AbortSignal) => Promise<ClaudeAdmission>;

const validCard = getValidator('#/definitions/ApprovalCard');
const validBinding = getValidator('#/definitions/ActionBinding');
const validConsumption = getValidator('#/definitions/ApprovalConsumption');

// The host's own refusal of a callback it recorded with no engine request.
export class HostDenial extends Error {
  constructor(readonly reason: DenyCode) { super(reason); }
}

function childHook(state: Pick<SessionCheckpoint, 'childPermissions' | 'vendorSessionId'>, call: PreToolCall, digest: string) {
  const hooks = claudeRequests(state).filter(([, entry]) => entry.kind === 'claudePreToolUse' && entry.state !== 'admitted' &&
    entry.toolCallId === call.toolUseId && entry.parameterDigest === digest && entry.target.vendorSessionId === call.sessionId);
  if (hooks.length !== 1) return;
  const entry = hooks[0]![1];
  if (entry.state === 'denied') throw new HostDenial(entry.reason ?? 'parentEnded');
  return entry.cwd === call.cwd && entry.deadlineMs !== undefined ? entry : undefined;
}

function originalAction(state: Pick<SessionCheckpoint, 'active' | 'childPermissions' | 'vendorSessionId'>, call: PreToolCall): ClaudeToolAction {
  const round: PreToolRound | undefined = state.active;
  const digest = parameterDigest(call.tool, call.input);
  const pending = round?.live.target.vendorSessionId === call.sessionId ?
    round.live.pendingRequests.filter(p => p.toolCallId === call.toolUseId && p.parameterDigest === digest) : [];
  const own = pending.length === 1 && round?.preToolUse?.find(p => p.vendorRequestId === pending[0]!.vendorRequestId);
  const child = own ? undefined : childHook(state, call, digest);
  const hook = own || child;
  if (!hook || hook.cwd !== call.cwd) {
    if (!round || round.live.target.vendorSessionId !== call.sessionId) throw new Error('Claude session changed');
    throw new Error('No matching live PreToolUse request');
  }
  const { vendorRequestId, deadlineMs } = hook as { vendorRequestId: string; deadlineMs: number };
  const target = child ? child.target : round!.live.target;
  const sourceRef = target.vendorSessionId + '/' + vendorRequestId;
  // The same original as execution.finalEvidence in the world's report ingestion.
  const actionId = JSON.stringify([target.round.attemptId, 'action', sourceRef, call.toolUseId]);
  return { actionId, request: { kind: 'vendor', target, vendorRequestId, toolCallId: call.toolUseId },
    cwd: hook.cwd!, tool: call.tool, input: call.input, parameterDigest: digest, deadlineMs, coverage: claudePreToolCoverage,
    ...(child && { child: true }) };
}

function checkBinding(binding: ActionBinding, action: ClaudeToolAction) {
  if (binding.actionId !== action.actionId || binding.parameterDigest !== action.parameterDigest ||
      !isDeepStrictEqual(binding.request, action.request) || !isDeepStrictEqual(binding.originalAction.round, action.request.target.round) ||
      !Number.isSafeInteger(binding.expiresAtMs) || binding.expiresAtMs > action.deadlineMs) {
    throw new Error('Approval belongs to another invocation or deadline');
  }
}

export class ClaudePermissions {
  readonly hooks: PreToolUseHooks = preToolUseHooks(call => this.decide(call));
  private waiting = new Map<string, { request: VendorInvocation; wake(): void; reconnect(): void }>();
  private remoteLoss = new AbortController();
  remoteDisconnected() { this.remoteLoss.abort(); }

  private handshake?: PromiseWithResolvers<void>;
  private held = new Set<() => void>();

  // The host adopted, joined or declined a held vendor turn. Its waiting callbacks read the checkpoint again.
  heldReleased() {
    for (const wake of [...this.held]) wake();
  }

  // A callback of a turn the engine has not decided on yet waits until the held output is replayed.
  async whileHeld(toolUseId: string, signal: AbortSignal) {
    while (this.store.snapshot().vendorTurn?.calls.includes(toolUseId)) {
      signal.throwIfAborted();
      const released = Promise.withResolvers<void>();
      const wake = () => released.resolve();
      this.held.add(wake);
      signal.addEventListener('abort', wake, { once: true });
      try { await released.promise; }
      finally { this.held.delete(wake); signal.removeEventListener('abort', wake); }
    }
    signal.throwIfAborted();
  }

  constructor(private store: Pick<CheckpointFile, 'snapshot' | 'update'>, private disconnected: AbortSignal,
    private admit: Admit, private flush: () => void,
    // If the original call enters Task-22's wrapper, bind this fresh dispatch to that
    // invocation's trusted executor. A later lookup of the consumption cannot dispatch.
    private bindWrapperDispatch?: (action: ClaudeToolAction, dispatch: ClaudeDispatch) => void | string | Promise<void | string>,
    private managedCliPath?: () => string | undefined) {}

  // Detaching the engine leaves the vendor connection and the SDK callback alive.
  engineDetached() {
    this.handshake ??= Promise.withResolvers<void>();
    for (const pending of this.waiting.values()) pending.reconnect();
  }

  // Call only after Task-9 has authenticated the replacement engine.
  engineReconnected() {
    this.handshake?.resolve();
    delete this.handshake;
    for (const pending of this.waiting.values()) pending.reconnect();
  }

  changed(request: VendorInvocation) {
    const pending = this.waiting.get(request.vendorRequestId);
    if (pending && isDeepStrictEqual(request, pending.request)) pending.wake();
  }

  private async decide(call: PreToolCall): Promise<PreToolDecision> {
    await this.whileHeld(call.toolUseId, AbortSignal.any([call.signal, this.disconnected]));
    let action: ClaudeToolAction;
    try { action = originalAction(this.store.snapshot(), call); }
    catch (error) {
      if (error instanceof HostDenial) return denyPreToolUse(denialText(error.reason));
      throw error;
    }
    const decision = isDirectRawdeskBash(call.tool, call.input, this.managedCliPath?.())
      ? allowPreToolUse()
      : await this.decideOriginal(action, call);
    const ownerApproved = decision !== 'unlisted' && decision.hookSpecificOutput.permissionDecision === 'allow';
    const updated = decision !== 'unlisted' && 'updatedInput' in decision.hookSpecificOutput ? decision.hookSpecificOutput.updatedInput : undefined;
    const updatedDigest = updated ? parameterDigest(call.tool, updated) : undefined;
    // decideOriginal marks the action when its request became a background subagent's while it waited.
    if (!action.child) {
      if (ownerApproved) {
        await this.store.update(state => recordApprovedPreToolUse(state, {
          attemptId: action.request.target.round.attemptId,
          toolCallId: call.toolUseId,
          parameterDigest: action.parameterDigest,
          ...(updatedDigest && { updatedDigest }),
        }));
      }
      return decision;
    }
    // The engine closes the child's approval occupancy on this reply; can_use_tool still follows an allow.
    const allowed = decision === 'unlisted' || decision.hookSpecificOutput.permissionDecision === 'allow';
    await this.store.update(state => answerClaudeHook(state, action.request.vendorRequestId, allowed ? 'allow' : 'deny',
      updatedDigest, ownerApproved));
    this.flush();
    return decision;
  }

  private async decideOriginal(action: ClaudeToolAction, call: PreToolCall): Promise<PreToolDecision> {
    const { request } = action;
    const id = request.vendorRequestId;
    if (this.waiting.has(id)) throw new Error('PreToolUse callback already held');
    let expiresAtMs = action.deadlineMs;
    const expiry = new AbortController();
    const signal = AbortSignal.any([this.remoteLoss.signal, this.disconnected, call.signal, expiry.signal]);
    const closed = Promise.withResolvers<void>();
    const onClose = () => closed.resolve();
    signal.addEventListener('abort', onClose, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const armTimer = (deadlineMs: number) => {
      clearTimeout(timer);
      expiresAtMs = deadlineMs;
      const remaining = deadlineMs - Date.now();
      if (remaining > 0) timer = setTimeout(() => armTimer(deadlineMs), remaining);
      else expiry.abort();
    };
    armTimer(expiresAtMs);
    let pendingCard: ApprovalCard | undefined;
    let wrapperBound = false;
    let wrapperToken: string | void = undefined;
    const current = () => {
      signal.throwIfAborted();
      const live = originalAction(this.store.snapshot(), call);
      if (!isDeepStrictEqual(live.request, request) || live.parameterDigest !== action.parameterDigest ||
          live.cwd !== action.cwd || live.deadlineMs !== action.deadlineMs) throw new Error('Claude request changed');
      // The same request moved to its subagent before the round's terminal (6.6). It is asked and answered as the subagent's.
      if (live.child) action.child = true;
    };
    try {
      while (!signal.aborted && Date.now() < expiresAtMs) {
        const changed = Promise.withResolvers<void>();
        const previousLink = new AbortController();
        const replaced = Promise.withResolvers<void>();
        this.waiting.set(id, { request, wake: changed.resolve, reconnect() {
          replaced.resolve();
          changed.resolve();
          previousLink.abort();
        } });
        if (this.handshake) {
          await Promise.race([this.handshake.promise, closed.promise]);
          continue;
        }
        current();
        if (wrapperBound) {
          if (Date.now() >= expiresAtMs) break;
          return allowPreToolUse(wrapperToken ? wrapperInput(action.input, wrapperToken) : undefined);
        }
        const read = this.admit(action, AbortSignal.any([signal, previousLink.signal]));
        const gate = await Promise.race([read, closed.promise, replaced.promise]);
        if (signal.aborted || Date.now() >= expiresAtMs) break;
        if (previousLink.signal.aborted) continue;
        current();
        if (!gate) throw new Error('Missing approval response');
        if (gate.kind === 'unlisted' && !pendingCard && isDeepStrictEqual(gate, { kind: 'unlisted' })) return 'unlisted';
        if (gate.kind === 'denied') {
          if (!isDenyCode(gate.reason) || Object.keys(gate).length !== 2) throw new Error('Invalid approval denial');
          await this.recordDenial(action, gate.reason);
          return denyPreToolUse(denialText(gate.reason));
        }
        if (gate.kind === 'dispatch') {
          const { binding, consumption } = gate.dispatch;
          if (!validBinding(binding) || !validConsumption(consumption)) throw new Error('Invalid approval consumption');
          checkBinding(binding, action);
          if (consumption.actionId !== action.actionId || consumption.approvalId !== 'approval/' + action.actionId ||
              consumption.dispatchState !== 'releasedUnconfirmed' || consumption.consumedAtMs >= binding.expiresAtMs ||
              (pendingCard && !isDeepStrictEqual(pendingCard.action.binding, binding))) {
            throw new Error('Consumption does not release this callback');
          }
          armTimer(binding.expiresAtMs);
          if (expiry.signal.aborted) return denyPreToolUse(expiredReason);
          if (!this.bindWrapperDispatch) return allowPreToolUse();
          wrapperToken = await Promise.race([this.bindWrapperDispatch(action, gate.dispatch), closed.promise]);
          // A confirmed binding survives an engine change. Recheck the handshake and
          // original request before releasing the callback, without consuming again.
          wrapperBound = !signal.aborted;
          continue;
        }
        if (gate.kind !== 'card' || !validCard(gate.card)) throw new Error('Invalid approval card');
        const card = gate.card;
        const { approval, decision } = card;
        checkBinding(card.action.binding, action);
        if (approval.actionId !== action.actionId || approval.approvalId !== 'approval/' + action.actionId ||
            (pendingCard && !isDeepStrictEqual(pendingCard.action, card.action))) throw new Error('Approval card changed');
        if (approval.state === 'rejected') {
          if (decision?.outcome !== 'rejected' || decision.approvalId !== approval.approvalId ||
              decision.actionId !== action.actionId || !decision.reason?.trim()) throw new Error('Invalid owner rejection');
          return denyPreToolUse(decision.reason);
        }
        if (approval.state === 'expired') return denyPreToolUse(expiredReason);
        if (card.consumption || (card.result && card.result.state !== 'notApplied')) {
          return denyPreToolUse('原动作已有消费或结果，请核对原回执。');
        }
        if (card.result || approval.state !== 'pending') {
          return denyPreToolUse(card.result?.reason || card.reason || '本次调用没有可用的批准。');
        }
        if (decision) throw new Error('Pending card already has a decision');
        pendingCard = card;
        armTimer(card.action.binding.expiresAtMs);
        await Promise.race([changed.promise, closed.promise]);
      }
      this.remoteLoss.signal.throwIfAborted();
      if (Date.now() >= expiresAtMs) {
        // Queue the expiration even while the engine is down. On ingestion the
        // world writer applies refreshManagedApproval to this original request.
        await this.store.update(state => {
          enqueue(state, [{ kind: 'driver.vendorReply', target: request.target,
            vendorRequestId: id, outcome: 'timedOut', sourceRef: call.sessionId + '/' + id + '/timedOut' }]);
          const child = this.childEntry(state, request);
          if (child) dropChildRequest(state, child[0]);
        });
        this.flush();
        return denyPreToolUse(expiredReason);
      }
      throw new Error('Claude callback closed');
    } catch (error) {
      if (!this.remoteLoss.signal.aborted) throw error;
      await this.store.update(state => {
        const active = state.active;
        const child = this.childEntry(state, request);
        if (child) {
          dropChildRequest(state, child[0]);
          enqueue(state, [{ kind: 'driver.vendorReply', target: request.target, vendorRequestId: id, outcome: 'disconnected',
            sourceRef: request.target.vendorSessionId + '/' + id + '/disconnected' }]);
          denialActivity(state, child[1], 'executionDisconnected');
        } else if (active && isDeepStrictEqual(active.live.target, request.target))
          enqueue(state, withdrawRequest(active, id, 'disconnected'));
      });
      this.flush();
      return denyPreToolUse(denialText('executionDisconnected'));
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onClose);
      this.waiting.delete(id);
    }
  }

  private childEntry(state: SessionCheckpoint, request: VendorInvocation): [string, ClaudeChildRequest] | undefined {
    if (request.kind !== 'vendor') return;
    return claudeRequests(state).find(([, entry]) => entry.kind === 'claudePreToolUse' && entry.state === 'waiting' &&
      entry.vendorRequestId === request.vendorRequestId && isDeepStrictEqual(entry.target, request.target));
  }

  // The world refused a background subagent's call. The parent round shows why.
  private async recordDenial(action: ClaudeToolAction, reason: DenyCode) {
    await this.store.update(state => {
      const child = this.childEntry(state, action.request);
      if (child) denialActivity(state, child[1], reason);
    });
  }
}
