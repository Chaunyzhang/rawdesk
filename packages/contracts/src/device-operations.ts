import type { OperationTypes as Generated } from '../generated/devices/operations.js';
import type { SendMessageParams } from '../generated/base/types.js';
import type { DirectDispatchParams, DirectMessageParams } from '../generated/devices/types.js';
import type { PeerSendParams } from '../generated/collaboration/types.js';
import type { DispatchParams, PeerDispatchParams } from '../generated/work/types.js';

export { operations, schemaFile } from '../generated/devices/operations.js';
export interface OperationTypes extends Omit<Generated, 'conversation.send' | 'assignments.dispatch'> {
  'conversation.send': Omit<Generated['conversation.send'], 'params'> & {
    params: Generated['conversation.send']['params'] | SendMessageParams | DirectMessageParams | PeerSendParams;
  };
  'assignments.dispatch': Omit<Generated['assignments.dispatch'], 'params'> & {
    params: DispatchParams | DirectDispatchParams | PeerDispatchParams;
  };
}
