import type { DatabaseSync } from 'node:sqlite';
import type { ConversationSnapshot, ConversationUpdate, ExclusivePosition, RoleAddress } from '@rawdesk/contracts/base';
import { asMember } from '@rawdesk/conversations/members';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import { readGroupMailbox, subscribeGroupMailbox } from './group-read.js';

export interface MailboxRead {
  roleId: string;
  conversationId?: string;
  cursor?: string;
  after?: ExclusivePosition;
  viewer?: ConversationViewer;
  snapshotId?: string;
  filter?: Record<string, unknown>;
  includeRoundActivity?: boolean;
  includeTiming?: boolean;
}

/**
 * Prepares SQLite readers for paginated snapshots (`conversation.read`) and exclusive change streams
 * (`conversation.subscribe`) backed directly by `memory_entry_roles`.
 */
export function prepareMailboxReader(db: DatabaseSync) {
  const worldRow = db.prepare('SELECT device_id, instance_id, world_id FROM world_state LIMIT 1');
  return (query: MailboxRead): { snapshot?: ConversationSnapshot; update?: ConversationUpdate } => {
    const ws = worldRow.get() as { device_id: string; instance_id: string; world_id: string };
    const role: RoleAddress = {
      deviceId: String(ws.device_id),
      instanceId: String(ws.instance_id),
      worldId: String(ws.world_id),
      roleId: query.roleId,
    };
    const viewer: ConversationViewer = query.viewer ?? { author: asMember(role) };
    if (query.after !== undefined) {
      return {
        update: subscribeGroupMailbox(db, viewer, {
          role,
          after: query.after,
          ...(query.conversationId !== undefined && { conversationId: query.conversationId }),
          ...(query.includeRoundActivity !== undefined && { includeRoundActivity: query.includeRoundActivity }),
          ...(query.includeTiming !== undefined && { includeTiming: query.includeTiming }),
        }),
      };
    }
    return {
      snapshot: readGroupMailbox(db, viewer, {
        role,
        ...(query.conversationId !== undefined && { conversationId: query.conversationId }),
        ...(query.cursor !== undefined && { cursor: query.cursor }),
        ...(query.includeRoundActivity !== undefined && { includeRoundActivity: query.includeRoundActivity }),
        ...(query.snapshotId !== undefined && { snapshotId: query.snapshotId }),
        ...(query.filter !== undefined && { filter: query.filter }),
      }),
    };
  };
}
