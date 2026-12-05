// Existing groups default to the Stage-1 business-only projection for source
// compatibility. Peer operations carry the current wire view across those groups.
import type { OperationTypes as Generated } from '../generated/devices/operations.js';
import type { PeerSendParams } from '../generated/collaboration/types.js';
import type { AssignmentView, PeerDispatchParams } from '../generated/work/types.js';

export { operations, schemaFile } from '../generated/devices/operations.js';
export interface OperationTypes extends Omit<Generated, 'conversation.send' | 'assignments.dispatch' | 'assignments.read'> {
  'conversation.send': Omit<Generated['conversation.send'], 'params'> & { params: PeerSendParams<'wire'> };
  'assignments.dispatch': Omit<Generated['assignments.dispatch'], 'params' | 'result'> & {
    params: PeerDispatchParams<'wire'>; result: AssignmentView<'wire'>;
  };
  'assignments.read': Omit<Generated['assignments.read'], 'result'> & { result: AssignmentView<'wire'> };
}
