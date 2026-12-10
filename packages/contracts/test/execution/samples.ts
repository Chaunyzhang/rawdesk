import { readFileSync } from 'node:fs';
import type { OpenRoundV2 } from '@rawdesk/contracts/harness';
import type { ChunkProgress, OperationTypes } from '@rawdesk/contracts/devices';
import type { RemoteArchiveACK, RemoteOpenRound, RemoteSessionRPC, RemoteSessionRPCLookup, RemoteSessionRPCReply,
  RemoteStreamSegment } from '@rawdesk/contracts/devices/execution';

export const samples: {
  localOpen: OpenRoundV2; remoteOpen: RemoteOpenRound; segment: RemoteStreamSegment; archiveAck: RemoteArchiveACK;
  write: Pick<OperationTypes['workspaces.write'], 'target' | 'params'> & { commandId: string };
  chunkProgress: ChunkProgress;
  listing: OperationTypes['workspaces.list']['result']; readFile: OperationTypes['workspaces.read']['result'];
  cliRpc: RemoteSessionRPC; rpcLookup: RemoteSessionRPCLookup; missingReply: RemoteSessionRPCReply;
} = JSON.parse(readFileSync(new URL('../stage-3/task-1b/wire.json', import.meta.url), 'utf8'));

export const world = { deviceId: 'desk', instanceId: 'studio', worldId: 'press' };
export const execution = { deviceId: 'worker-box', instanceId: 'exec-blue' };
export const otherInstance = { ...execution, instanceId: 'exec-green' };
