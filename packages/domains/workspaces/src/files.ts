import { isDeepStrictEqual } from 'node:util';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import type { FindWorkspaceParams, ListWorkspaceParams, ReadWorkspaceParams, WorkspaceFileContents, WorkspaceListing,
  WorkspaceLocation, WorkspaceWriteReceipt, WriteWorkspaceParams } from '@rawdesk/contracts/work';
import { getValidator } from '@rawdesk/contracts/work/validate';

export type FileOrigin = InstanceAddress | Pick<import('@rawdesk/contracts/devices').AuthenticatedMailLink, 'source' | 'sourceGeneration'>;

export interface WorkspaceFilesPort {
  list(params: ListWorkspaceParams): Promise<WorkspaceListing>;
  find(params: FindWorkspaceParams): Promise<WorkspaceListing>;
  read(params: ReadWorkspaceParams): Promise<WorkspaceFileContents>;
  write(commandId: string, params: WriteWorkspaceParams, source?: FileOrigin): Promise<WorkspaceWriteReceipt>;
  query(commandId: string, source?: FileOrigin): Promise<WorkspaceWriteReceipt | undefined>;
}

type RowRef = { domain: string; id: string };
type Reader = { readRow(ref: RowRef): { version: number; value: Record<string, unknown> } | undefined };
const valid = getValidator('#/definitions/WorkspaceWriteReceipt');

// Record the verified evidence in the caller's company transaction. An
// indeterminate action can acquire a receipt later under the original key.
export function recordFileReceipt(tx: Reader, origin: FileOrigin, commandId: string,
  target: WorkspaceLocation, receipt: WorkspaceWriteReceipt) {
  if (!valid(receipt) || receipt.commandId !== commandId ||
      (receipt.current && !isDeepStrictEqual(receipt.current.location, target)) ||
      (receipt.proposed && !isDeepStrictEqual(receipt.proposed.location.holder, target.holder))) {
    throw Object.assign(new Error('File receipt does not match the requested object'), { code: 'INVALID_ARGUMENT' });
  }
  const source = 'source' in origin ? [origin.source, origin.sourceGeneration] : [origin.deviceId, origin.instanceId];
  const ref = { domain: 'workspaces.fileAction', id: canonicalJson([source, target.holder, commandId]) };
  const old = tx.readRow(ref), value = { target, receipt };
  if (old) {
    if (isDeepStrictEqual(old.value, value)) return { rows: [] };
    if (!isDeepStrictEqual(old.value.target, target) || (old.value.receipt as WorkspaceWriteReceipt).state !== 'unknown') {
      throw Object.assign(new Error('File action already recorded'), { code: 'WRITE_CONFLICT' });
    }
  }
  const expectedVersion = old?.version ?? 0;
  return { rows: [{ ref, expectedVersion, next: { version: expectedVersion + 1, value } }] };
}
