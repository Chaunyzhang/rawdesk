import { once } from 'node:events';
import type { DatabaseSync } from 'node:sqlite';
import { BroadcastChannel } from 'node:worker_threads';
import type { ActivityUpdate, CommandEnvelope, ExclusivePosition, WireCommandEnvelope, WorldAddress } from '@rawdesk/contracts/base';
import {
  activitySnapshot, readActivityUpdates, readRoleActivity, validateExclusivePosition, type ActivityRead,
} from '@rawdesk/search-views/role-activity';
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
  const { request, caller, trustedOwner } = query;
  const { roleId, cursor, after } = request.params;
  const viewer = conversationViewer(world, caller, trustedOwner);
  const role = typeof roleId === 'string' ? roleId : undefined;
  const common = {
    ...options,
    ...remoteActivity(db, world, viewer, { staticSnapshot: true }),
    scope: { world, ...(role !== undefined && { roleId: role }) },
    snapshotId: request.commandId,
  };
  if (request.method === 'activity.subscribe') {
    return readActivityUpdates(db, viewer, {
      ...common,
      after: after as ExclusivePosition,
    });
  }
  const snapshot = readRoleActivity(db, viewer, {
    ...common,
    ...(typeof cursor === 'string' && { cursor }),
  });
  return activitySnapshot(snapshot);
}

/**
 * Builds public IPC readers for `activity.query` and `activity.subscribe` backed by `finalReader`.
 */
export function activityReaders(
  options: Start,
  control: ReturnType<typeof controls>,
  finalReader: FinalReaders['finalReader'],
): Record<string, Reader> {
  const projection = (request: WireCommandEnvelope, ctx: ReadContext) => {
    ctx.world(request.target.worldId!);
    return finalReader(options, request.target.worldId!).request({
      kind: 'public', request,
      caller: ctx.caller, trustedOwner: control.localOwner(ctx.caller),
    });
  };
  return {
    async *'activity.query'(wire, ctx) {
      yield await projection(wire, ctx);
    },
    async *'activity.subscribe'(wire, context) {
      const { target, params } = wire as CommandEnvelope<'activity.subscribe'>;
      let after = validateExclusivePosition(params.after);
      const world = context.world(target.worldId);
      const channel = new BroadcastChannel(options.launch + '/' + target.worldId);
      let committed = new AbortController();
      channel.onmessage = ({ data }) => {
        if (data?.kind === 'speechDraft') return;
        if (data?.kind === 'roundChanged' && params.roleId !== undefined && data.roleId !== params.roleId) return;
        committed.abort(); committed = new AbortController();
      };
      let initialConfirmed = false;
      try {
        while (!context.signal.aborted) {
          const wake = AbortSignal.any([context.signal, world.changed, committed.signal]);
          const batch = await projection({ ...wire, params: { ...params, after } }, context) as ActivityUpdate;
          after = batch.through;
          if (!initialConfirmed || batch.events.length > 0 || !batch.caughtUp) {
            initialConfirmed = true;
            yield batch;
          }
          if (!batch.caughtUp) continue;
          if (!wake.aborted) await once(wake, 'abort');
        }
      } finally { channel.close(); }
    },
  };
}
