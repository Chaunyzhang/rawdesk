import { readFileSync } from 'node:fs';
import type { OpenRound } from '@rawdesk/contracts/driver';
import type { ChunkProgress, OperationTypes } from '@rawdesk/contracts/devices';
import type { RemoteArchiveACK, RemoteOpenRound, RemoteSessionRPC, RemoteSessionRPCLookup, RemoteSessionRPCReply,
  RemoteStreamSegment } from '@rawdesk/contracts/devices/execution';

export const samples: {
  localOpen: OpenRound; remoteOpen: RemoteOpenRound; segment: RemoteStreamSegment; archiveAck: RemoteArchiveACK;
  write: Pick<OperationTypes['workspaces.write'], 'target' | 'params'> & { commandId: string };
  chunkProgress: ChunkProgress;
  listing: OperationTypes['workspaces.list']['result']; readFile: OperationTypes['workspaces.read']['result'];
  cliRpc: RemoteSessionRPC; rpcLookup: RemoteSessionRPCLookup; missingReply: RemoteSessionRPCReply;
} = JSON.parse(readFileSync(new URL('./wire.json', import.meta.url), 'utf8'));

export const company = { deviceId: 'desk', instanceId: 'studio', companyId: 'press' };
export const execution = { deviceId: 'worker-box', instanceId: 'exec-blue' };
export const otherInstance = { ...execution, instanceId: 'exec-green' };
