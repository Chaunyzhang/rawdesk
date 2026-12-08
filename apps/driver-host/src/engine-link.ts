import { isDeepStrictEqual } from 'node:util';
import type { EngineEndpointRegistration, InstanceAddress } from '@rawdesk/contracts/base';
import type { DriverCapabilities, DriverCheckpoint, DriverHandshake, FrameHeader, OpenRoundRejected } from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import type { HarnessReport } from '@rawdesk/contracts/harness';
import type { RoundReport } from '@rawdesk/driver-claude/events';
import { liveRound, type CheckpointFile, type SessionCheckpoint } from './checkpoint.js';

export interface EngineConnection {
  peer: InstanceAddress;
  local: InstanceAddress;
  engineLaunchId: string;
  generation: number;
  // Resolves when the receiving engine has persisted a report. On loss, the
  // original report ID stays in the checkpoint for the newly registered writer.
  deliver(report: DriverCheckpoint | OpenRoundRejected | (RoundReport & { header: FrameHeader }) | HarnessReport): Promise<unknown>;
  drained?(): void;
}

export function checkHeader(header: FrameHeader, outbound: FrameHeader) {
  if (!header.requestId || header.requestId !== outbound.requestId || header.protocolMajor !== 1 ||
      !isDeepStrictEqual(header.sender, outbound.receiver) || !isDeepStrictEqual(header.receiver, outbound.sender) ||
      header.engineLaunchId !== outbound.engineLaunchId || header.connectionGeneration !== outbound.connectionGeneration) {
    throw new Error('Frame does not match the authenticated connection');
  }
}

function outbound(connection: EngineConnection, requestId: string): FrameHeader {
  return { protocolMajor: 1, requestId, engineLaunchId: connection.engineLaunchId,
    connectionGeneration: connection.generation, sender: connection.local, receiver: connection.peer };
}

const validHandshake = getValidator('#/definitions/DriverHandshake');

export class EngineLink {
  private current?: EngineConnection;
  private last?: EngineConnection;
  private handshaking?: EngineConnection;
  private readonly disconnected = new WeakSet<EngineConnection>();
  private draining = new Set<EngineConnection>();
  private released = false;

  constructor(private store: CheckpointFile, readonly driverLaunchId: string,
    private registration: () => Promise<EngineEndpointRegistration>, private vendorLive: () => boolean,
    private detached?: () => void) {}

  owns(store: CheckpointFile) { return this.store === store; }

  async handshake(connection: EngineConnection, request: DriverHandshake, capabilities: DriverCapabilities, connected?: () => void, continueEngine = false): Promise<DriverCheckpoint> {
    if (this.released) throw new Error('Host session was released');
    if (!validHandshake(request)) throw new Error('Invalid driver handshake');
    const previous = this.last;
    const registration = await this.registration();
    if (this.released || this.disconnected.has(connection) || (this.last !== previous && this.last?.engineLaunchId !== connection.engineLaunchId)) {
      throw new Error('Handshake superseded');
    }
    checkHeader(request.header, outbound(connection, request.header.requestId));
    const state = this.store.snapshot();
    // A re-bound physical host may resume the authenticated original engine socket once.
    const continuing = continueEngine && !previous && state.engine?.generation === connection.generation;
    if (registration.deviceId !== connection.peer.deviceId || registration.instanceId !== connection.peer.instanceId ||
        registration.engineLaunchId !== connection.engineLaunchId || !isDeepStrictEqual(request.tree, state.tree) ||
        (state.seat && !isDeepStrictEqual(state.seat.execution, connection.local)) ||
        (state.engine?.engineLaunchId === connection.engineLaunchId && state.engine.generation >= connection.generation && !continuing) ||
        (this.last?.engineLaunchId === connection.engineLaunchId && this.last.generation >= connection.generation)) {
      throw new Error('Driver handshake does not match the registered engine or tree');
    }
    this.handshaking = connection;
    try {
      this.last = connection;
      if (this.current) this.disconnect(this.current);
      // Persist the generation on managed sessions so replacing this process cannot
      // re-enable an old engine connection. Legacy single-tree links keep their handshake.
      if (state.seat) await this.store.update(next => {
        if (this.handshaking !== connection) throw new Error('Handshake superseded');
        next.engine = { engineLaunchId: connection.engineLaunchId, generation: connection.generation };
      });
      if (this.handshaking !== connection) throw new Error('Handshake superseded');
      const checkpoint = this.store.snapshot();
      const live = liveRound(checkpoint);
      const reply: DriverCheckpoint = { kind: 'driver.checkpoint', challenge: request.challenge, tree: checkpoint.tree,
        header: outbound(connection, request.header.requestId), driverLaunchId: this.driverLaunchId, capabilities,
        positions: [{ consumer: 'driverHost', stream: 'rawOutput', contiguousThrough: checkpoint.contiguousThrough, gaps: [] }],
        ...(live && this.vendorLive() ? { liveRound: live } : {}) };
      const negotiation = await connection.deliver(reply) as { issued?: { originalRequestId: string } } | undefined;
      if (this.handshaking !== connection) throw new Error('Handshake superseded');
      this.current = connection;
      const admission = this.store.snapshot().admission;
      if (admission?.receipt.state === 'notSent' && (!negotiation?.issued || negotiation.issued.originalRequestId === admission.requestId))
        await this.replayRejected(connection, admission.requestId);
      if (this.current !== connection) throw new Error('Handshake superseded');
      connected?.();
      this.flush();
      return reply;
    } finally {
      if (this.handshaking === connection) delete this.handshaking;
    }
  }

  require(connection: EngineConnection, header: FrameHeader) {
    if (connection !== this.current) throw new Error('Engine connection is detached');
    checkHeader(header, outbound(connection, header.requestId));
  }

  async replayRejected(connection: EngineConnection, requestId: string) {
    const admission = this.store.snapshot().admission;
    if (this.current !== connection || admission?.requestId !== requestId || admission.receipt.state !== 'notSent' ||
        admission.receipt.sourceRef !== requestId) throw new Error('Original negative admission is unavailable on this connection');
    const { permit } = admission;
    await connection.deliver({ kind: 'driver.openRejected', header: outbound(connection, requestId),
      attemptId: permit.binding.round.attemptId, permitId: permit.permitId, dispatch: 'notSent',
      error: { code: 'HOST_OFFLINE', retry: 'none', location: 'execution.openRound', correlationId: requestId } });
  }

  async replayOpened(connection: EngineConnection, header: FrameHeader) {
    this.require(connection, header);
    const admission = this.store.snapshot().admission;
    if (!admission?.opened || admission.requestId !== header.requestId) return;
    await connection.deliver({ ...admission.opened, header: outbound(connection, openedRequestId(admission.requestId, admission.opened)) });
  }

  disconnect(connection: EngineConnection) {
    this.disconnected.add(connection);
    if (this.handshaking === connection) delete this.handshaking;
    if (this.current === connection) {
      delete this.current;
      this.detached?.();
    }
  }

  release() {
    this.released = true;
    delete this.handshaking;
    if (this.current) this.disconnect(this.current);
  }

  flush() {
    const connection = this.current;
    if (!connection || this.draining.has(connection)) return;
    this.draining.add(connection);
    void this.drain(connection);
  }

  private async drain(connection: EngineConnection) {
    try {
      while (this.current === connection) {
        const snapshot = this.store.snapshot();
        const entry = snapshot.reports[0];
        const extra = this.nextExtra(snapshot, connection, entry ? entry.order ?? 0 : Infinity);
        if (extra) {
          const refused = extra.report.kind === 'driver.roundOpenedV2' && snapshot.admission?.receipt.state === 'notSent' &&
            snapshot.admission.requestId === extra.report.openRequestId;
          if (!refused) await connection.deliver(extra.report);
          await this.store.update(state => {
            if (this.current !== connection) return;
            const queue = state.extraReports!;
            const i = queue.findIndex(item => item.order === extra.order);
            if (i >= 0) queue.splice(i, 1);
          });
          continue;
        }
        if (!entry) { connection.drained?.(); return; }
        await connection.deliver({ ...entry.report, header: outbound(connection, entry.id) });
        await this.store.update(state => {
          const queued = state.reports[0];
          if (queued?.id !== entry.id || this.current !== connection) return false;
          if (queued.report.kind === 'driver.toolProgress' && !isDeepStrictEqual(queued.report, entry.report)) return false;
          state.reports.shift();
          return true;
        });
      }
    } catch {
      this.disconnect(connection);
    } finally { this.draining.delete(connection); }
  }

  private nextExtra(state: SessionCheckpoint, connection: EngineConnection, before: number) {
    for (const entry of state.extraReports ?? []) {
      if (entry.order >= before) break;
      const opened = entry.report;
      return { id: entry.id, order: entry.order, report: { ...opened, header: outbound(connection, openedRequestId(entry.id, opened)) } };
    }
  }
}

function openedRequestId(id: string, report: { kind: string; openRequestId?: string }) {
  return report.kind === 'driver.roundOpenedV2' && report.openRequestId === id
    ? JSON.stringify([report.kind, id]) : id;
}
