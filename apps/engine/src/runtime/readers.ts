import { agentReaders } from '../execution/agent-commands.js';
import { measureChildStop } from '../execution/host-control.js';
import type { InboxSnapshot, SystemMessagePage } from '@rawdesk/contracts/owner';
import type { PeerRoute } from '../execution/peer-placement.js';
import { readPeerArtifact, type peerArtifactAccess } from '../execution/peer-artifacts.js';
import type { ReadPeerArtifactParams } from '@rawdesk/contracts/work';
import { workspaceAuthority } from '../mcp/peer-rpc.js';
import { once } from 'node:events';
import { worldChanges } from './world-changes.js';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { BroadcastChannel } from 'node:worker_threads';
import type { DraftCursor } from './round-updates.js';
import { accountingReadDomains } from '@rawdesk/command-runtime/pricing-commands';
import { readBudget } from '@rawdesk/budget/limits';
import type { ReadUsageHistoryParams } from '@rawdesk/contracts/accounting';
import { workReadDomains, workViews } from '@rawdesk/command-runtime/assignment-commands';
import { approvalReadDomains, readApprovalRules } from '@rawdesk/command-runtime/managed-action';
import { readOwnerCredentials, readOwnerGrants } from '@rawdesk/command-runtime/owner-authorize';
import type { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import type { ApprovalCard } from '@rawdesk/contracts/approval';
import { operations as approvalOps } from '@rawdesk/contracts/approval/operations';
import { getValidator as approvalValidator } from '@rawdesk/contracts/approval/validate';
import {
  type CommandEnvelope, type ExclusivePosition, type WorldAddress, type ConversationUpdate,
  type WireCommandEnvelope,
} from '@rawdesk/contracts/base';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import { sameInstance } from '@rawdesk/contracts/devices';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import type { TreeRef } from '@rawdesk/contracts/driver';
import type { ControlReadings, InterruptReceipt, LiveControlReadings } from '@rawdesk/contracts/intervention';
import { operations as originalOps } from '@rawdesk/contracts/original/operations';
import { getValidator as originalValidator } from '@rawdesk/contracts/original/validate';
import { checkHarnessCaller, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { CollaborationRequest } from '@rawdesk/command-runtime/collaboration-ports';
import { scopeCarriesBudget } from '@rawdesk/organization/world';
import { wakeReadDomains, wakeStatus } from '../execution/triggers.js';
import { operations as allOwnerOps } from '@rawdesk/contracts/owner/operations';
import { getValidator as ownerValidator } from '@rawdesk/contracts/owner/validate';
import type { LedgerScope } from '@rawdesk/contracts/round';
import { operations as allRoundOps } from '@rawdesk/contracts/round/operations';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import type { SessionToken } from '@rawdesk/contracts/work';
import { isWorkspaceTool, localFailure } from '@rawdesk/device-transport/local';
import { validateChatExclusivePosition } from '@rawdesk/sqlite-store/group-read';
import type { WorldRead, WorldSnapshot } from '@rawdesk/sqlite-store/read-worker';
import type { observedCapabilities } from '../execution/capabilities.js';
import { observeTool, observationError } from '../execution/approval-commands.js';
import { type ReadWorld, failure, broker, BrokerNotConnected, deliveryStore } from '../execution/broker.js';
import type { AssignmentRead } from '../execution/peer-mail-read.js';
import { interventionAssembly } from '../execution/intervene.js';
import { occupancyAssembly } from '../execution/wake.js';
import { workspaceReaders } from '../execution/peer-workspaces.js';
import { createSessionIdentity } from '../mcp/identity.js';
import { callCli, createSessionTools } from '../mcp/server.js';
import { readRoster, type EngineAssembly } from '../server.js';
import type { FinalReaders } from './final-reader.js';
import { activityReaders } from './activity-page.js';
import type { OwnerCommand, controls } from './owner-control.js';
import { publicGroups, accountingVariants, accountingValidator } from './operation-groups.js';
import type { Start } from './writer-config.js';

type ReadContext = Parameters<NonNullable<EngineAssembly['readers']>[string]>[1];
type Reader = NonNullable<EngineAssembly['readers']>[string];
const { 'budget.read': _roundBudget, ...roundOps } = allRoundOps;
const { 'budget.setLimit': _ownerBudget, ...ownerOps } = allOwnerOps;
export const groups = [
  { operations: approvalOps, getValidator: approvalValidator },
  ...publicGroups,
  { operations: originalOps, getValidator: originalValidator },
  { operations: accountingVariants, getValidator: accountingValidator },
  { operations: roundOps, getValidator: roundValidator }, { operations: ownerOps, getValidator: ownerValidator },
];
type ViewMethod = keyof typeof workReadDomains;
type ApprovalView = { card: ApprovalCard } | { observe: string; pinBase: boolean; execution: import('@rawdesk/contracts/base').InstanceAddress };
type RoundControlView = { tree?: TreeRef; lastControl?: InterruptReceipt };

function controlReaders(options: Start, control: ReturnType<typeof controls>, finalReader: FinalReaders['finalReader']): Record<string, Reader> {
  const readers = interventionAssembly.readers!;
  const byCommand: Reader = async function* (wire, ctx) {
    const request = wire as WorkRequest<'occupancy.interruptStatus'>;
    if (request.params.commandId === undefined) { yield* readers[wire.method]!(wire, ctx); return; }
    ctx.world(request.target.worldId);
    const page = await finalReader(options, request.target.worldId).request({ kind: 'status', request }) as WorldSnapshot;
    yield* readers[wire.method]!(wire, { ...ctx, world: () => ({ changed: ctx.signal, read: async () => page }) });
  };
  const occupancyQuery: Reader = async function* (wire, ctx) {
    const request = wire as HarnessRequest<'occupancy.capacity' | 'occupancy.capabilities'>;
    const error = checkHarnessCaller(request, ctx.caller);
    if (error) throw localFailure(error, wire.commandId);
    if (request.method === 'occupancy.capabilities') {
      ctx.world(request.target.worldId);
      const { round, session, report, remote } = await finalReader(options, request.target.worldId).request({ kind: 'capabilities', request,
        caller: ctx.caller, trustedOwner: control.localOwner(ctx.caller) }) as ReturnType<typeof observedCapabilities> & { remote?: PeerRoute };
      const { runtime } = report;
      if (runtime.actualHostBuild && runtime.actualDriverVersion && runtime.actualExecutableVersion) {
        const { roleId, ...world } = request.target;
        const measurement = await measureChildStop(options, world, session, runtime, round, remote);
        if (measurement?.feature === 'subagent.independentStop' && isDeepStrictEqual(measurement.runtime, runtime) &&
            measurement.sourceRef && (measurement.state === 'supported' || measurement.state === 'unsupported')) {
          report.subagents.independentStop = { state: measurement.state, sourceRef: measurement.sourceRef };
        }
      }
      yield report;
    } else {
      const capacity = await broker(options, { occupancy: { method: request.method, target: request.target, params: request.params } })
        .catch(error => { throw error instanceof BrokerNotConnected ? localFailure('HOST_OFFLINE', request.commandId) : failure(error, request.commandId); });
      if (!harnessValidator('#/definitions/CapacityStatus')(capacity)) throw localFailure('PROTOCOL_UNSUPPORTED', request.commandId);
      yield capacity;
    }
  };
  const deviceQuery: Reader = async function* (wire, ctx) {
    const worldId = wire.target.worldId ?? (ctx.caller as ReturnType<typeof sessionCaller>).session?.role.worldId;
    if (worldId) ctx.world(worldId);
    yield await broker(options, { devices: { wire, worldId } }, ctx.signal);
  };
  return { 'devices.status': deviceQuery, 'devices.capabilities': deviceQuery, 'occupancy.interruptStatus': byCommand,
    'occupancy.capacity': occupancyQuery, 'occupancy.capabilities': occupancyQuery,
    async *'occupancy.controlReadings'(wire, ctx) {
      const request = wire as WorkRequest<'occupancy.controlReadings'>;
      const { round } = request.params;
      ctx.world(request.target.worldId);
      const { tree, lastControl } = await finalReader(options, request.target.worldId).request({ kind: 'controlReadings', request }) as RoundControlView;
      const live = tree && await broker<LiveControlReadings | null>(options, {
        treeControl: { action: 'read', tree, round, requestId: request.commandId },
      });
      yield { round, ...(lastControl && { lastControl }), ...(live && { live }) } satisfies ControlReadings;
    },
    async *'conversation.readRounds'(wire, ctx) {
      const request = wire as WorkRequest<'conversation.readRounds'>;
      ctx.world(request.target.worldId);
      yield await finalReader(options, request.target.worldId).request({ kind: 'roundActivity', request, caller: ctx.caller, trustedOwner: control.localOwner(ctx.caller) });
    },
    async *'memory.graph'(wire, ctx: ReadContext & { graphPreview?: boolean }) {
      const request = wire as WorkRequest<'memory.graph'>;
      ctx.world(request.target.worldId);
      yield await finalReader(options, request.target.worldId).request({ kind: 'graph', request, caller: ctx.caller,
        trustedOwner: control.localOwner(ctx.caller), ...(ctx.graphPreview && { preview: true }) });
    },
  };
}

function workReaders(options: Start, control: ReturnType<typeof controls>, finalReader: FinalReaders['finalReader']): Record<string, Reader> {
  const views = Object.keys(workReadDomains) as ViewMethod[];
  const readView: Reader = async function* (wire, ctx) {
    const world = wire.target as WorldAddress;
    const method = wire.method as ViewMethod;
    if (method === 'assignments.read') {
      ctx.world(world.worldId);
      yield await finalReader(options, world.worldId).request({ kind: 'assignment', request: wire as AssignmentRead, caller: ctx.caller, trustedOwner: control.localOwner(ctx.caller) });
      return;
    }
    if (method === 'organization.listWorkers') {
      if (('activeOnly' in wire.params || 'includeRoleIds' in wire.params) && !control.localOwner(ctx.caller))
        throw localFailure('ACCESS_DENIED', wire.commandId);
      ctx.world(world.worldId);
      yield await finalReader(options, world.worldId).request({ kind: 'workers', request: wire as WorkRequest<typeof method> });
      return;
    }
    const snapshot = await ctx.world(world.worldId).read({ domains: workReadDomains[method] });
    const view = workViews(snapshot, () => undefined);
    try {
      switch (method) {
        case 'occupancy.dispatchStatus': yield view[method](wire as WorkRequest<typeof method>); break;
      }
    } catch (error) { throw failure(error, wire.commandId); }
  };
  return {
    ...Object.fromEntries(views.map(method => [method, readView])),
    async *'assignments.revisions'(wire, ctx) {
      if (!control.localOwner(ctx.caller)) throw localFailure('ACCESS_DENIED', wire.commandId);
      const request = wire as WorkRequest<'assignments.revisions'>;
      ctx.world(request.target.worldId);
      yield await finalReader(options, request.target.worldId).request({ kind: 'assignmentRevisions', request });
    },
    async *'occupancy.statuses'(wire, ctx) {
      if (!control.localOwner(ctx.caller)) throw localFailure('ACCESS_DENIED', wire.commandId);
      const request = wire as WorkRequest<'occupancy.statuses'>;
      ctx.world(request.target.worldId);
      yield await finalReader(options, request.target.worldId).request({ kind: 'statuses', request });
    },
    async *'assignments.list'(wire, ctx) {
      const request = wire as WorkRequest<'assignments.list'>;
      if (request.params.latestOnly && !control.localOwner(ctx.caller)) throw localFailure('ACCESS_DENIED', wire.commandId);
      ctx.world(request.target.worldId);
      yield await finalReader(options, request.target.worldId).request({ kind: 'assignments', request });
    },
    async *'artifacts.read'(wire, ctx) {
      const request = wire as WorkRequest<'artifacts.read'>;
      if (!sameInstance(request.target, options.instance)) throw localFailure('INSTANCE_MISMATCH', wire.commandId);
      const { deviceId, instanceId, worldId } = request.target;
      const target = { deviceId, instanceId, worldId };
      const world = ctx.world(worldId);
      let params: ReadPeerArtifactParams;
      let unresolved;
      if ('asset' in wire.params) params = wire.params as ReadPeerArtifactParams;
      else {
        try {
          yield await deliveryStore(options, worldId, query => world.read(query)).read(request, ctx.caller);
          return;
        } catch (error) {
          const rejected = failure(error, wire.commandId);
          if (rejected.error.code !== 'WRITE_CONFLICT' || rejected.error.location !== 'params.ref') throw rejected;
          unresolved = { ...rejected, hint: '请核对工作树版本。读取交付附件时，把 assignments_read 返回的完整 attachments[i]（含 scope 和 version）传给 params.asset。' };
        }
        const { ref, ...range } = request.params;
        const { deliveryAsset } = await world.read({ deliveryVersion: ref });
        if (!deliveryAsset || deliveryAsset.scope.worldId !== worldId) throw unresolved;
        params = { asset: deliveryAsset, ...range };
      }
      try { yield await readPeerArtifact(options, target, params, ctx.caller,
        () => finalReader(options, worldId).request({ kind: 'peerArtifact', asset: params.asset, caller: ctx.caller }) as Promise<ReturnType<typeof peerArtifactAccess>>); }
      catch (error) {
        const rejected = failure(error, wire.commandId);
        // A version alone must not reveal whether another scope has this file.
        if (unresolved && ['ACCESS_DENIED', 'NOT_FOUND', 'WRITE_CONFLICT'].includes(rejected.error.code)) throw unresolved;
        throw rejected;
      }
    },
  };
}

type SessionHandler = (command: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>, graphPreview?: boolean) => Promise<unknown>;
export function readTools(readers: Record<string, Reader>, context: Omit<ReadContext, 'caller'>, surface: 'mcp' | 'cli' = 'mcp') {
  const handlers = new Map<string, SessionHandler>();
  handlers.set('organization.read', async (_command, caller) => {
    const { deviceId, instanceId, worldId } = caller.session.role;
    const roster = await readRoster({ deviceId, instanceId, worldId }, context.world(worldId));
    return { worlds: roster ? [roster] : [] };
  });
  for (const { operations } of groups) for (const [method, op] of Object.entries(operations)) {
    const reader = readers[method];
    if (op.kind !== 'query' || !reader) continue;
    handlers.set(method, async (command, caller, graphPreview) => {
      // Both full and summary MCP results distinguish an exact binding from the seat's appointment.
      const modelBindings = surface === 'mcp' && method === 'agents.bindings';
      for await (const value of reader(command, { ...context, caller, ...(graphPreview && { graphPreview }),
        ...(modelBindings && { modelBindings }) })) return value;
      throw localFailure('HOST_OFFLINE', command.commandId);
    });
  }
  return handlers;
}

// This private envelope travels over the existing authenticated, instance-selected local link.
// Only the nested command and the verified role ever reach the receipt writer.
export const cliMethods = { 'session.query': { kind: 'query' }, 'session.command': { kind: 'command' } } as const;
export function cliWire(wire: unknown): boolean {
  if (!baseValidator('#/definitions/CommandEnvelope')(wire)) return false;
  const { target, params, commandId } = wire as WireCommandEnvelope;
  const inner = params.command as WireCommandEnvelope;
  if (typeof params.secret !== 'string' || !target.worldId || inner?.commandId !== commandId) return false;
  if (isWorkspaceTool(inner.method)) return baseValidator('#/definitions/InstanceAddress')(inner.target) &&
    baseValidator('#/definitions/WorldAddress')(target);
  return isDeepStrictEqual(inner?.target, target) || (['organization.read', 'occupancy.capacity', 'devices.status', 'devices.capabilities', 'tools.list', 'tools.call'].includes(inner.method) &&
    isDeepStrictEqual(inner.target, { deviceId: target.deviceId, instanceId: target.instanceId }));
}

export function worldReaders(options: Start, control: ReturnType<typeof controls>, { finalReader }: FinalReaders): Record<string, Reader> {
  const projection = (request: WireCommandEnvelope, ctx: ReadContext, after?: number, draftBase?: DraftCursor) => {
    ctx.world(request.target.worldId!);
    return finalReader(options, request.target.worldId!).request({ kind: 'public', request, ...(after !== undefined && { after }),
      ...(draftBase && { draftBase }), caller: ctx.caller, trustedOwner: control.localOwner(ctx.caller) });
  };
  const view: Reader = async function* (wire, ctx) { yield await projection(wire, ctx); };
  const subscribe: Reader = async function* (wire, context) {
    const world = context.world(wire.target.worldId!);
    const channel = new BroadcastChannel(options.launch + '/' + wire.target.worldId);
    let committed = new AbortController();
    channel.onmessage = ({ data }) => {
      if (data?.kind === 'speechDraft' || data?.kind === 'roundChanged') return;
      committed.abort(); committed = new AbortController();
    };
    let after = Number(wire.params.afterSequence ?? 0);
    try {
      while (!context.signal.aborted) {
        const wake = AbortSignal.any([context.signal, world.changed, committed.signal]);
        const page = await projection(wire, context, after) as InboxSnapshot | SystemMessagePage;
        after = Math.max(after, page.position.watermark);
        if ('items' in page) {
          if (page.items.length) yield { items: page.items, commitSequence: after };
        } else if (page.messages.length) {
          yield { messages: page.messages, commitSequence: after };
        }
        if (!wake.aborted) await once(wake, 'abort');
      }
    } finally { channel.close(); }
  };
  const conversationSubscribe: Reader = async function* (wire, context) {
    const { target, params } = wire as CommandEnvelope<'conversation.subscribe'>;
    let after: ExclusivePosition;
    try { after = validateChatExclusivePosition(params.after); }
    catch (reason) { throw failure(reason, wire.commandId); }
    const world = context.world(target.worldId);
    const channel = new BroadcastChannel(options.launch + '/' + target.worldId);
    let committed = new AbortController();
    const rounds = params.includeRoundActivity === true;
    let draftBase: DraftCursor | undefined;
    let legacy: ConversationUpdate['speechDraft'];
    let cleared = false;
    let initialConfirmed = false;
    channel.onmessage = ({ data }) => {
      if (data?.kind === 'speechDraft' && (!rounds || data.roleId !== target.roleId)) return;
      if (data?.kind === 'roundChanged' && (!rounds || data.roleId !== target.roleId)) return;
      committed.abort(); committed = new AbortController();
    };
    try {
      while (!context.signal.aborted) {
        const wake = AbortSignal.any([context.signal, world.changed, committed.signal]);
        const batch = await projection({ ...wire, params: { ...params, after } }, context, undefined, draftBase) as
          ConversationUpdate & { draftUnchanged?: true };
        after = batch.through;
        const { speechDraft, speechAppend, draftUnchanged, timing, ...rest } = batch;
        let draftChanged = false;
        const nextTiming = timing ? { ...timing } : undefined;
        if (rounds && rest.caughtUp && !draftUnchanged) {
          const frame = speechAppend ?? speechDraft;
          if (params.draftDeltas && frame?.attemptId && frame.segmentId) {
            const { roundId, attemptId, segmentId, sequence } = frame;
            draftBase = { roundId, attemptId, segmentId, sequence, offsetUtf16: (speechAppend?.offsetUtf16 ?? 0) + frame.text.length };
            draftChanged = true;
          } else {
            draftBase = undefined;
            draftChanged = speechDraft ? legacy?.sequence !== speechDraft.sequence ||
              legacy.roundId !== speechDraft.roundId || legacy.text !== speechDraft.text : !cleared;
            legacy = speechDraft;
          }
          cleared = !frame;
        }
        if (nextTiming && !(draftChanged && (speechDraft || speechAppend))) delete nextTiming.firstDeltaAtMs;
        const hasPayload = rest.entries.length > 0 || (rest.roundChanges?.length ?? 0) > 0 || draftChanged || !rest.caughtUp;
        if (!initialConfirmed || hasPayload) {
          initialConfirmed = true;
          yield {
            ...rest,
            ...(draftChanged && (speechAppend ? { speechAppend } : speechDraft ? { speechDraft } : { draftCleared: true })),
            ...(nextTiming && Object.keys(nextTiming).length > 0 && { timing: nextTiming }),
          };
        }
        if (!rest.caughtUp) continue;
        if (!wake.aborted) await once(wake, 'abort');
      }
    } finally { channel.close(); }
  };
  const readers: Record<string, Reader> = {
    ...occupancyAssembly.readers, ...controlReaders(options, control, finalReader), ...workReaders(options, control, finalReader),
    ...activityReaders(options, control, finalReader), ...workspaceReaders(options), ...agentReaders(options),
    async *'approvals.read'(wire, ctx) {
      const request = wire as WorkRequest<'approvals.read'>;
      ctx.world(request.target.worldId);
      const reader = finalReader(options, request.target.worldId);
      const query = { kind: 'approval' as const, request, caller: ctx.caller, trustedOwner: control.localOwner(ctx.caller) };
      let view = await reader.request(query) as ApprovalView;
      if ('observe' in view) {
        let source: Awaited<ReturnType<typeof observeTool>>;
        try { source = await observeTool(options, request.target, view.observe, view.pinBase, 'read', view.execution); }
        catch (error) {
          const { card } = await reader.request({ ...query, stored: true }) as { card: ApprovalCard };
          const pending = !card.result && !card.consumption && (card.approval.state === 'pending' || card.approval.state === 'approved');
          yield pending ? { ...card, reason: [card.reason, observationError(error, request.commandId).location].filter(Boolean).join(' ') } : card;
          return;
        }
        view = await reader.request({ ...query, source }) as { card: ApprovalCard };
      }
      yield view.card;
    },
    async *'approvals.readRules'(wire, ctx) {
      const world = wire.target as WorldAddress;
      const { rows } = await ctx.world(world.worldId).read({ domains: approvalReadDomains['approvals.readRules'] });
      try {
        yield readApprovalRules({ world, readRow: ref => rows.find(r => r.ref.id === ref.id)?.row },
          ctx.caller);
      } catch (error) { throw failure(error, wire.commandId); }
    },
    async *'session.query'(wire, ctx) {
      const command = wire.params.command as WireCommandEnvelope;
      const world = ctx.world(wire.target.worldId!);
      const secret = String(wire.params.secret);
      const snapshot = await world.read({ domains: ['session.token'] });
      const identity = createSessionIdentity(d => snapshot.rows.find(r => r.ref.id === d)?.row.value as SessionToken | undefined, () => []);
      const tools = createSessionTools(groups, readTools({ ...readers, ...ctx.instanceReaders }, ctx, 'cli'));
      yield await callCli(tools, identity, secret, ctx.caller.source, options.instance, command, async (command, session) => {
        const { deviceId, instanceId, worldId } = session.role;
        if (worldId !== wire.target.worldId) throw localFailure('ACCESS_DENIED', command.commandId);
        const address = { deviceId, instanceId, worldId };
        const { rows } = await world.read({ domains: ['devices.trust'] });
        workspaceAuthority({ world: address, readRow: ref =>
          rows.find(item => item.ref.domain === ref.domain && item.ref.id === ref.id)?.row }, command);
      });
    },
    'occupancy.status': view, 'conversation.read': view, 'conversation.timeline': view, 'conversation.deliveryStatus': view,
    'system.messages': view, 'system.subscribe': subscribe, 'inbox.subscribe': subscribe,
    'inbox.list': view, 'inbox.read': view, 'notifications.status': view, 'power.status': view, 'mcp.list': view,
    'revisions.read': view, 'revisions.list': view, 'organization.readAvatar': view,
    'conversation.list': view, 'conversation.members': view,
    async *'wakeups.status'(wire, ctx) {
      const { target, params } = wire as CollaborationRequest<'wakeups.status'>;
      const page = await ctx.world(target.worldId).read({ domains: wakeReadDomains });
      yield wakeStatus(page, { ...options.instance, worldId: target.worldId }, target, params);
    },
    'conversation.subscribe': conversationSubscribe,
    async *'runtime.subscribe'(wire, ctx) {
      if (!control.localOwner(ctx.caller) || !sameInstance(wire.target, options.instance))
        throw localFailure('ACCESS_DENIED', wire.commandId);
      const id = wire.target.worldId!;
      yield* worldChanges(ctx.world(id), options.launch, id, options.endpoint.instanceRoot, ctx.signal);
    },
    async *'occupancy.recoveryStatus'(wire, context) {
      const request = wire as HarnessRequest<'occupancy.recoveryStatus'>;
      context.world(request.target.worldId);
      yield await finalReader(options, request.target.worldId).request({ kind: 'recovery', request,
        caller: context.caller, trustedOwner: control.localOwner(context.caller) });
    },
    async *'budget.read'(wire, context) {
      const world = wire.target as WorldAddress;
      const params = wire.params as Parameters<typeof readBudget>[2];
      const snapshot = await context.world(world.worldId).read({
        domains: [...accountingReadDomains(params), 'organization.world', 'organization.node'],
      });
      if (params.worldId !== undefined && params.worldId !== world.worldId) throw localFailure('INVALID_ARGUMENT', wire.commandId);
      const rowMap = new Map(snapshot.rows.map(item => [JSON.stringify([item.ref.domain, item.ref.id]), item.row]));
      const reader = { world, readRow: (ref: { domain: string; id: string }) => rowMap.get(JSON.stringify([ref.domain, ref.id])) };
      const carryNodeBudget = params.scope !== 'node'
        ? true
        : typeof params.scopeId === 'string' && scopeCarriesBudget(reader, { scope: 'node', worldId: world.worldId, scopeId: params.scopeId });
      const currency = snapshot.rows.filter(row => row.ref.domain === 'budget.ledger' || row.ref.domain === 'budget.limit').map(row => row.row.value.scope as LedgerScope)
        .find(scope => (scope.kind === 'world' && scope.scopeId === world.worldId) ||
          (params.scope === 'node' && scope.kind === 'node' && scope.scopeId === params.scopeId))?.currency ?? 'USD';
      yield readBudget(world, currency, params, snapshot, carryNodeBudget);
    },
    async *'budget.usageHistory'(wire, context) {
      // Owner only: the whole world's spending by role, for the statistics page.
      if (context.caller.principal !== 'owner') throw localFailure('ACCESS_DENIED', wire.commandId);
      const world = wire.target as WorldAddress;
      const params = wire.params as ReadUsageHistoryParams;
      if (params.dayBoundariesMs?.some((edge, i, edges) => i > 0 && edge <= edges[i - 1]!))
        throw localFailure('INVALID_ARGUMENT', wire.commandId);
      if (!sameInstance(world, options.instance)) throw localFailure('INSTANCE_MISMATCH', wire.commandId);
      context.world(world.worldId);
      yield await finalReader(options, world.worldId).request({ kind: 'usageHistory', params });
    },
    async *'privacy.listGrants'(wire, context) {
      const request = wire as OwnerCommand<'privacy.listGrants'>;
      yield await readOwnerGrants(request.target, request, context.caller, undefined, 1,
        query => context.world(request.target.worldId).read(query));
    },
    async *'privacy.listCredentials'(wire, context) {
      const request = wire as OwnerCommand<'privacy.listCredentials'>;
      yield await readOwnerCredentials(request.target, request, context.caller, query => context.world(request.target.worldId).read(query));
    },
  };
  return readers;
}

export function worldSessions(db: DatabaseSync) {
  return createSessionIdentity(digest => {
    const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='session.token' AND id=?").get(digest);
    return row && JSON.parse(String(row.value_json)) as SessionToken;
  }, (_tx, role, generation) => db.prepare(`SELECT id FROM current_rows WHERE domain='session.token'
      AND value_json->>'$.role.roleId'=? AND value_json->>'$.occupancyGeneration'=? AND value_json->>'$.revoked'=0`)
    .all(role.roleId, generation).map(row => String(row.id)));
}

export function sessionReadContext(world: WorldAddress, read: ReadWorld): Omit<ReadContext, 'caller'> {
  return {
    signal: new AbortController().signal,
    worldIds: [world.worldId],
    world(id: string) {
      if (id !== world.worldId) throw localFailure('ACCESS_DENIED');
      return { changed: this.signal, read: (query: WorldRead = {}) => read(query) };
    },
  };
}
