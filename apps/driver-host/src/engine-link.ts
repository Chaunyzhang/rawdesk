import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { EngineEndpointRegistration, InstanceAddress } from '@rawdesk/contracts/base';
import type { DriverCheckpoint, DriverHandshake, DriverHandshakeACK, FrameHeader } from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { reportForPeer, type HarnessReport } from '@rawdesk/contracts/harness';
import type { RoundReport } from '@rawdesk/driver-claude/events';
import { liveRound, type CheckpointFile, type SessionCheckpoint } from './checkpoint.js';

export interface EngineConnection {
  peer: InstanceAddress;
  local: InstanceAddress;
  engineLaunchId: string;
  generation: number;
  // Resolves when the receiving engine has persisted a report. On loss, the
  // original report ID stays in the checkpoint for the newly registered writer.
  deliver(report: DriverCheckpoint | (RoundReport & { header: FrameHeader }) | HarnessReport): Promise<void | DriverHandshakeACK>;
  skipped?(requestId: string): void;
  drained?(): void;
}

// A checkpoint reply with no advertisement is from a pre-negotiation engine.
function acceptedReport(report: RoundReport, versions?: DriverHandshakeACK['reportVersions']): RoundReport | undefined {
  const version = versions?.[report.kind];
  if (versions && !version) return;
  if (report.kind === 'driver.activity' || report.kind === 'driver.toolProgress') return version ? report : undefined;
  if ((version ?? 1) >= 2) return report;
  if (report.kind === 'driver.toolResult') { const { activity, ...legacy } = report; return legacy; }
  if (report.kind === 'driver.approvalPending') { const { toolName, input, ...legacy } = report; return legacy; }
  if (report.kind === 'driver.terminal') { const { activityVersion, ...legacy } = report; return legacy; }
  return report;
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
  private versions: DriverHandshakeACK['reportVersions'] | undefined;
  private last?: EngineConnection;
  private handshaking?: EngineConnection;
  private readonly disconnected = new WeakSet<EngineConnection>();
  private draining = new Set<EngineConnection>();
  private released = false;

  constructor(private store: CheckpointFile, readonly driverLaunchId: string,
    private registration: () => Promise<EngineEndpointRegistration>, private vendorLive: () => boolean,
    private detached?: () => void) {}

  owns(store: CheckpointFile) { return this.store === store; }

  handshake(connection: EngineConnection, request: DriverHandshake): Promise<void>;
  handshake(connection: EngineConnection, request: DriverHandshake, commandVersions: Record<string, number>, connected?: () => void, continueEngine?: boolean): Promise<DriverCheckpoint>;
  async handshake(connection: EngineConnection, request: DriverHandshake, commandVersions?: Record<string, number>, connected?: () => void, continueEngine = false): Promise<DriverCheckpoint | void> {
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
        header: outbound(connection, request.header.requestId), driverLaunchId: this.driverLaunchId,
        positions: [{ consumer: 'driverHost', stream: 'rawOutput', contiguousThrough: checkpoint.contiguousThrough, gaps: [] }],
        ...(live && this.vendorLive() ? { liveRound: live } : {}) };
      const ack = await connection.deliver(reply);
      if (this.handshaking !== connection) throw new Error('Handshake superseded');
      this.versions = ack?.kind === 'driver.handshakeAck' ? ack.reportVersions : undefined;
      if (commandVersions && this.versions?.['driver.commandCapabilities']) {
        await connection.deliver({ kind: 'driver.commandCapabilities', header: outbound(connection, randomUUID()),
          driverLaunchId: this.driverLaunchId, tree: checkpoint.tree, commandVersions });
        if (this.handshaking !== connection) throw new Error('Handshake superseded');
      }
      this.current = connection;
      connected?.();
      this.flush();
      if (commandVersions) return reply;
    } finally {
      if (this.handshaking === connection) delete this.handshaking;
    }
  }

  require(connection: EngineConnection, header: FrameHeader) {
    if (connection !== this.current) throw new Error('Engine connection is detached');
    checkHeader(header, outbound(connection, header.requestId));
  }

  async replayOpened(connection: EngineConnection, header: FrameHeader) {
    this.require(connection, header);
    const admission = this.store.snapshot().admission;
    if (!admission?.opened || admission.requestId !== header.requestId) return;
    const delivery = reportForPeer({ ...admission.opened,
      ...(admission.opened.kind === 'driver.roundOpenedV2' && admission.resumeEvidence !== undefined &&
        { resumeEvidence: admission.resumeEvidence }), header: outbound(connection, admission.requestId) }, this.versions);
    if (delivery.state === 'send') await connection.deliver(delivery.report);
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
          if (extra.report) await connection.deliver(extra.report);
          const removed = await this.store.update(state => {
            if (this.current !== connection) return;
            const queue = state.extraReports!;
            const i = queue.findIndex(item => item.order === extra.order);
            if (i < 0) return;
            if (extra.report?.kind === 'driver.roundOpened') queue[i]!.legacyDelivered = true;
            else queue.splice(i, 1);
            return true;
          });
          if (removed && !extra.report) connection.skipped?.(extra.id);
          continue;
        }
        if (!entry) { connection.drained?.(); return; }
        const report = acceptedReport(entry.report, this.versions);
        if (report) await connection.deliver({ ...report, header: outbound(connection, entry.id) });
        const removed = await this.store.update(state => {
          const queued = state.reports[0];
          if (queued?.id !== entry.id || this.current !== connection) return false;
          if (queued.report.kind === 'driver.toolProgress' && !isDeepStrictEqual(queued.report, entry.report)) return false;
          state.reports.shift();
          return true;
        });
        if (removed && !report) connection.skipped?.(entry.id);
      }
    } catch {
      this.disconnect(connection);
    } finally { this.draining.delete(connection); }
  }

  private nextExtra(state: SessionCheckpoint, connection: EngineConnection, before: number) {
    for (const entry of state.extraReports ?? []) {
      if (entry.order >= before) break;
      const opened = entry.report;
      const resumeEvidence = opened.kind === 'driver.roundOpenedV2' ? entry.resumeEvidence ??
        (state.admission?.requestId === opened.openRequestId ? state.admission.resumeEvidence : undefined) : undefined;
      const delivery = reportForPeer({ ...opened, ...(resumeEvidence !== undefined && { resumeEvidence }), header: outbound(connection, entry.id) }, this.versions);
      if (delivery.state === 'localOnly') return { id: entry.id, order: entry.order, report: undefined };
      if (delivery.state === 'send' && !(entry.legacyDelivered && delivery.report.kind === 'driver.roundOpened')) {
        return { id: entry.id, order: entry.order, report: delivery.report };
      }
    }
  }
}
