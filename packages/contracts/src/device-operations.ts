// Existing groups default to the Stage-1 business-only projection for source
// compatibility. Peer operations carry the current wire view across those groups.
import type { OperationTypes as Generated } from '../generated/devices/operations.js';
import type { SendMessageParams } from '../generated/base/types.js';
import type { DirectDispatchParams, DirectMessageParams } from '../generated/devices/types.js';
import type { PeerSendParams } from '../generated/collaboration/types.js';
import type { DeliveryStatus } from '../generated/intervention/types.js';
import type { AssignmentView, DispatchParams, PeerDispatchParams, Worker } from '../generated/work/types.js';

export { operations, schemaFile } from '../generated/devices/operations.js';
export interface OperationTypes extends Omit<Generated, 'conversation.send' | 'conversation.deliveryStatus' | 'assignments.dispatch' | 'assignments.read' | 'organization.spawnWorker'> {
  'conversation.send': Omit<Generated['conversation.send'], 'params'> & {
    params: Generated['conversation.send']['params'] | SendMessageParams<'wire'> | DirectMessageParams<'wire'> | PeerSendParams<'wire'>;
  };
  'assignments.dispatch': Omit<Generated['assignments.dispatch'], 'params' | 'result'> & {
    params: DispatchParams<'wire'> | DirectDispatchParams<'wire'> | PeerDispatchParams<'wire'>; result: AssignmentView<'wire'>;
  };
  'assignments.read': Omit<Generated['assignments.read'], 'result'> & { result: AssignmentView<'wire'> };
  'conversation.deliveryStatus': Omit<Generated['conversation.deliveryStatus'], 'result'> & { result: DeliveryStatus<'wire'> };
  'organization.spawnWorker': Omit<Generated['organization.spawnWorker'], 'result'> & { result: Worker<'wire'> };
}
