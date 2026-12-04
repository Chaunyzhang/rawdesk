import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import type { DriverCheckpoint, DriverHandshake, RoundPermit, VendorRoundRef } from '@rawdesk/contracts/driver';
import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import type { ProxyWatermark, StreamPosition, UpdateStatus, VersionSelection, WriterIdentity } from '@rawdesk/contracts/update';
import { getValidator as updateValidator } from '@rawdesk/contracts/update/validate';
import { currentHandoff, writerPhase, type HandoffRequest } from '@rawdesk/command-runtime/activation';
import { reattachRound } from '@rawdesk/command-runtime/admit-round';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { ActivationPort } from '@rawdesk/command-runtime/update-ports';
import { companyEpochWriter } from '@rawdesk/sqlite-store/writer-epoch';
import { intentRef, type MailIntent } from '../execution/wake.js';

// The retiring writer can record the originating command even when the healthy
// binary it is handing back to predates this event. The ticket stays unchanged.
export function handoffWithSource(root: string, request: HandoffRequest): HandoffRequest {
  const journal = JSON.parse(readFileSync(join(root, 'supervisor-updates.json'), 'utf8'));
  const record = journal.updates.at(-1);
  if (!record?.rollbackReason || record.updateId !== request.updateId ||
      record.attempt.nextEngineLaunchId !== request.nextEngineLaunchId) return request;
  const commands = journal.commands as { updateId: string; key: string; result?: UpdateStatus }[];
  return { ...request, rollbackCommands: commands.filter(c => c.updateId === request.updateId && !c.result)
    .map(({ key }) => ({ key, commandId: JSON.parse(key)[4] as string })) };
}

export interface HandoffSources {
  ticketLifetimeMs: number;
  // The incumbent reads committed contiguous positions (including gaps) at the cut.
  proxyWatermarks(tx: TransactionReader): ProxyWatermark[];
  // Trusted supervisor selection, independently of the activation RPC's payload.
  readSelection(updateId: string): VersionSelection | undefined;
}

type CutSources = Pick<HandoffSources, 'proxyWatermarks' | 'ticketLifetimeMs'>;
function handoffSource(writer: ReturnType<typeof companyEpochWriter>, sources: CutSources) {
  return {
    prepared: writer.prepared,
    async handoff(request: Parameters<ActivationPort['handoff']>[0]) {
      return writer.handoff(request, tx => sources.proxyWatermarks(tx), sources.ticketLifetimeMs);
    },
  };
}

// Under the supervisor's instance lock, a confirmed exited launch has no worker
// to issue its cut. The replacement may record preparation and fence that exact
// incumbent using the same live DB and proxy inventory, without a business writer.
export function stoppedHandoffSource(db: DatabaseSync, stopped: WriterIdentity, sources: CutSources) {
  return handoffSource(companyEpochWriter(db, stopped), sources);
}

// One per company on the private writer worker. Only the three control methods
// cross the authenticated supervisor channel. User/driver writes use transactions.
export function bindRuntimeWriter(db: DatabaseSync, identity: WriterIdentity, sources: HandoffSources) {
  const writer = companyEpochWriter(db, identity);
  const source = handoffSource(writer, sources);
  const control: Omit<ActivationPort, 'readExecution'> = {
    handoff: source.handoff,
    async acquire(ticket) { return writer.acquire(ticket); },
    async activate(selection) { return writer.activate(selection, id => sources.readSelection(id)); },
  };
  return { transactions: writer.transactions, start: writer.start, prepared: writer.prepared, control };
}

function mergePositions(positions: StreamPosition[]): StreamPosition[] {
  const byStream = new Map<string, StreamPosition>();
  for (const position of positions) {
    if (position.gaps.some(gap => gap.first <= position.contiguousThrough || gap.last < gap.first)) {
      throw new Error('Invalid gap beyond contiguous stream position');
    }
    const key = position.consumer + '/' + position.stream;
    const saved = byStream.get(key);
    if (!saved || position.contiguousThrough > saved.contiguousThrough) {
      byStream.set(key, position);
    } else if (position.contiguousThrough === saved.contiguousThrough && position.gaps.length) {
      // Equal prefixes cannot prove that any known missing sequence was filled.
      const gaps: StreamPosition['gaps'] = [];
      for (const gap of [...saved.gaps, ...position.gaps].sort((a, b) => a.first - b.first)) {
        const last = gaps.at(-1);
        if (last && gap.first <= last.last + 1) last.last = Math.max(last.last, gap.last);
        else gaps.push({ ...gap });
      }
      byStream.set(key, { ...saved, gaps });
    }
  }
  return [...byStream.values()];
}

// After registration of the acquired endpoint, the original tree and host re-handshake.
// Report delivery/acknowledgement continues through ingestReport on this writer's transactions.
export function resumeCheckpoint(tx: TransactionReader, writer: WriterIdentity, link: AuthenticatedRoundLink,
  challenge: DriverHandshake, checkpoint: DriverCheckpoint, proxy: ProxyWatermark) {
  if (!driverValidator('#/definitions/DriverCheckpoint')(checkpoint) || !updateValidator('#/definitions/ProxyWatermark')(proxy)) {
    throw new Error('Invalid driver checkpoint or proxy watermark');
  }
  const phase = writerPhase(tx, writer);
  const ticket = currentHandoff(tx);
  const cut = ticket?.proxyWatermarks.find(entry => same(entry.tree, checkpoint.tree));
  if ((phase !== 'acquired' && phase !== 'active') || !cut || link.engineLaunchId !== writer.engineLaunchId ||
      link.local.deviceId !== tx.company.deviceId || link.local.instanceId !== tx.company.instanceId ||
      checkInboundHeader(link, checkpoint.header) ||
      !same(challenge.header, { ...checkpoint.header, sender: link.local, receiver: link.peer }) ||
      checkpoint.challenge !== challenge.challenge || !same(checkpoint.tree, challenge.tree) || !same(proxy.tree, cut.tree)) {
    throw new Error('Checkpoint differs from the registered writer, challenge or handoff tree');
  }
  const positions = mergePositions([...cut.positions, ...proxy.positions, ...checkpoint.positions]);
  const live = checkpoint.liveRound;
  if (!live) return { positions };
  const { round } = live.target;
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const vendor = tx.readRow({ domain: 'execution.vendorRound', id: round.attemptId })?.value as VendorRoundRef | undefined;
  if (!intent || !same(intent.tree, cut.tree) || !same(intent.round, round) || !same(intent.execution, link.peer) ||
      (vendor && (vendor.vendorSessionId !== live.target.vendorSessionId ||
        vendor.vendorConnectionGeneration !== live.target.vendorConnectionGeneration ||
        (vendor.vendorRoundId && vendor.vendorRoundId !== live.target.vendorRoundId)))) {
    throw new Error('Checkpoint is not for the original live round');
  }
  reattachRound(tx, round, live.consumptionId);
  const permit = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })?.value.permit as RoundPermit | undefined;
  if (!permit || permit.consumptionId !== live.consumptionId) throw new Error('Checkpoint consumption differs from the original permit');
  return { positions, liveRound: live, permitId: permit.permitId };
}
