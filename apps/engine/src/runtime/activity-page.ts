import { once } from 'node:events';
import type { DatabaseSync } from 'node:sqlite';
import { BroadcastChannel } from 'node:worker_threads';
import type { ActivitySnapshot, CommandEnvelope, WireCommandEnvelope, WorldAddress } from '@rawdesk/contracts/base';
import { activitySnapshot, activityUpdates, readRoleActivity, type ActivityRead } from '@rawdesk/search-views/role-activity';
import { remoteActivity } from '../execution/remote-evidence.js';
import type { EngineAssembly } from '../server.js';
import type { FinalReaders } from './final-reader.js';
import type { controls } from './owner-control.js';
import { conversationViewer, type PublicRead } from './world-views.js';
import type { Start } from './writer-config.js';

type ReadContext = Parameters<NonNullable<EngineAssembly['readers']>[string]>[1];
type Reader = NonNullable<EngineAssembly['readers']>[string];

/**
 * Projects an `activity.query` snapshot or incremental `activity.subscribe` update from the read DB.
 */
export function readWorldActivity(
  db: DatabaseSync,
  world: WorldAddress,
  query: PublicRead,
  options: Pick<ActivityRead, 'connectionGeneration'>,
) {
  const { request, caller, trustedOwner, after } = query;
  const { roleId, cursor } = request.params;
  const viewer = conversationViewer(world, caller, trustedOwner);
  const role = typeof roleId === 'string' ? roleId : undefined;
  const snapshot = readRoleActivity(db, viewer, {
    ...options, ...remoteActivity(db, world, viewer),
    scope: { world, ...(role !== undefined && { roleId: role }) }, snapshotId: request.commandId,
    ...(typeof cursor === 'string' && { cursor }), ...(after !== undefined && { afterSequence: after }),
  });
  return request.method === 'activity.query' ? activitySnapshot(snapshot) :
    { position: snapshot.position, events: activityUpdates(snapshot, after ?? 0) };
}

/**
 * Builds public IPC readers for `activity.query` and `activity.subscribe` backed by `finalReader`.
 */
export function activityReaders(
  options: Start,
  control: ReturnType<typeof controls>,
  finalReader: FinalReaders['finalReader'],
): Record<string, Reader> {
  const projection = (request: WireCommandEnvelope, ctx: ReadContext, after?: number) => {
    ctx.world(request.target.worldId!);
    return finalReader(options, request.target.worldId!).request({
      kind: 'public', request, ...(after !== undefined && { after }),
      caller: ctx.caller, trustedOwner: control.localOwner(ctx.caller),
    });
  };
  return {
    async *'activity.query'(wire, ctx) {
      yield await projection(wire, ctx);
    },
    async *'activity.subscribe'(wire, context) {
      const { target, params } = wire as CommandEnvelope<'activity.subscribe'>;
      const world = context.world(target.worldId);
      const channel = new BroadcastChannel(options.launch + '/' + target.worldId);
      let committed = new AbortController();
      channel.onmessage = ({ data }) => {
        if (data?.kind === 'speechDraft') return;
        if (data?.kind === 'roundChanged' && params.roleId !== undefined && data.roleId !== params.roleId) return;
        committed.abort(); committed = new AbortController();
      };
      let after = params.afterSequence;
      try {
        while (!context.signal.aborted) {
          const wake = AbortSignal.any([context.signal, world.changed, committed.signal]);
          const page = await projection(wire, context, after) as ActivitySnapshot;
          after = Math.max(after, page.position.watermark);
          yield* page.events;
          if (!wake.aborted) await once(wake, 'abort');
        }
      } finally { channel.close(); }
    },
  };
}
