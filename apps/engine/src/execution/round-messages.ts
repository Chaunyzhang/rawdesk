import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { BroadcastChannel } from 'node:worker_threads';
import type { AuthenticatedRoundLink, BudgetPort, DriverReport } from '@rawdesk/command-runtime/round-ports';
import type { CompanyAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { ControlResponse, DriverCheckpoint, OpenRound } from '@rawdesk/contracts/driver';
import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import type { TreeChallenge } from '@rawdesk/contracts/tree';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import { reportWithApprovals } from './approval-commands.js';
import { confirmTree, consumeOpenPermit, injectForOpen } from './dispatch.js';
import { driverHandshakeAck, InvalidDriverReport } from './ingest.js';
import { ingestControlResponse } from './intervene.js';
import type { LiveControl } from './round-control.js';
import type { MailIntent } from './wake.js';

export interface RoundMessageContext {
  frame: OpenRound<'wire'>;
  challenge: TreeChallenge;
  writer: WriterState;
  handshaken: boolean;
  terminalHandled: boolean;
  intent: MailIntent;
  role: RoleAddress;
  link: AuthenticatedRoundLink;
  budget: BudgetPort;
  commit: Commit;
  credentials: Record<string, string>;
  cliSecret: string;
  company: CompanyAddress;
  root: string;
  db: DatabaseSync;
  committed: BroadcastChannel;
  liveControls: Map<string, LiveControl>;
  controls: LiveControl;
  publishEndpoint(): Promise<string> | undefined;
  startWatching(): void;
  sealArchive(): Promise<void>;
  finishRound(): void;
}
type RoundReport = Exclude<DriverReport, DriverCheckpoint> | ControlResponse;
interface RoundMessage {
  method: string;
  id: unknown;
  params: any;
}
export type RoundMessageHandler = (context: RoundMessageContext, message: RoundMessage) =>
  object | void | Promise<object | void>;

export function requireRoundHandshake(context: RoundMessageContext) {
  if (!context.handshaken) throw new Error('Driver handshake missing');
}

// Ordinary requests share the same checkpoint requirement and the same reply envelope.
export function roundRequest(handle: (context: RoundMessageContext, params: any) => unknown): RoundMessageHandler {
  return (context, { id, params }) => {
    requireRoundHandshake(context);
    const result = handle(context, params);
    return result instanceof Promise ? result.then(result => ({ id, result })) : { id, result };
  };
}

export const roundLinkMessages: Record<string, RoundMessageHandler> = {
  async seal(context, { id }) {
    await context.sealArchive();
    context.terminalHandled = true;
    return { method: 'sealed', id };
  },
  opened() {},
  unconfirmed(_context, { params }) { throw new Error(params?.reason || 'Driver launch unconfirmed'); },
  invalidDriverReport(_context, { params }) { throw new InvalidDriverReport(params?.reason || 'Invalid driver report'); },
};

export const roundPermitMessages: Record<string, RoundMessageHandler> = {
  credentials: roundRequest(({ frame, intent, role, link, credentials, commit, company, root, cliSecret }) => {
    const environment: Record<string, string> = Object.create(null);
    const { businessId } = frame.permit.binding;
    if (businessId !== undefined) commit('execution.inject', tx => injectForOpen(tx, {
      peer: link.peer, round: intent.round, businessId, inject(ref, value) { environment[credentials[ref]!] = value; }
    },
      scope => !Object.hasOwn(credentials, scope.credentialRef) ? undefined : process.env['RAWDESK_CREDENTIAL_' + createHash('sha256').update(JSON.stringify([
        company.companyId, scope.businessId, scope.execution.deviceId, scope.execution.instanceId, scope.credentialRef
      ])).digest('hex')]));
    return { ...environment, RAWDESK_SESSION_TOKEN: cliSecret, RAWDESK_INSTANCE: company.instanceId, RAWDESK_INSTANCE_ROOT: root,
      RAWDESK_ROLE: JSON.stringify(role), RAWDESK_WORKSPACE: JSON.stringify(intent.workspace) };
  }),
  consume: roundRequest(({ frame, commit, budget }, permit) => {
    if (!isDeepStrictEqual(permit, frame.permit)) throw new Error('Wrong open permit');
    return commit('execution.consume', tx => consumeOpenPermit(tx, budget, frame.permit));
  }),
  confirm: roundRequest(async ({ intent, link, commit, publishEndpoint, startWatching }, identity) => {
    commit('execution.identity', tx => confirmTree(tx, intent.round.attemptId, link, identity));
    const endpoint = publishEndpoint();
    const result = endpoint && await endpoint;
    startWatching();
    return result;
  }),
};

export const roundReportMessages: Record<string, RoundMessageHandler> = {
  async report(context, { id, params }) {
    const { db, commit, committed, budget, link, intent, liveControls, controls, challenge } = context;
    // The host retains the request ID until the newly registered writer ACKs it.
    if (context.writer.relinquished) return { id, error: 'Writer handed off' };
    if (params?.kind === 'driver.checkpoint') {
      if (!isDeepStrictEqual(params.tree, intent.tree) || params.challenge !== challenge.challenge ||
          !isDeepStrictEqual(params.header, { ...challenge.header, sender: link.peer, receiver: link.local }))
        throw new InvalidDriverReport('Wrong driver checkpoint');
      context.handshaken = true;
      return { id, result: { handshake: driverHandshakeAck } };
    }
    requireRoundHandshake(context);
    if (!params || !driverValidator()(params)) throw new InvalidDriverReport('Invalid driver report');
    const report = params as RoundReport;
    const { roleId } = context.role;
    const ownsTerminal = () => report.kind === 'driver.terminal' && !context.terminalHandled &&
      report.target.round.attemptId === intent.round.attemptId && controls.attemptId === intent.round.attemptId &&
      (!liveControls.has(roleId) || liveControls.get(roleId)?.attemptId === controls.attemptId);
    // A replacement connection may replay the terminal before it registers a control.
    const finishing = ownsTerminal() && Boolean(db.prepare(`SELECT 1 FROM current_rows seat JOIN current_rows attempt
      ON attempt.domain='occupancy.attempt' AND attempt.id=seat.value_json ->> '$.attemptId'
      WHERE seat.domain='occupancy.current' AND seat.id=? AND attempt.id=? AND attempt.value_json ->> '$.terminalSourceId' IS NULL`
    ).get(roleId, controls.attemptId));
    if (finishing) await context.sealArchive();
    const result = commit('execution.report', tx => report.kind === 'driver.controlResponse'
      ? ingestControlResponse(db, tx, budget, link, intent.tree, intent.round.attemptId, report)
      : reportWithApprovals(db, tx, budget, link, intent.tree, report));
    committed.postMessage(result);
    if (report.kind === 'driver.roundOpened') liveControls.set(roleId, controls);
    if (report.kind === 'driver.roundOpened' || report.kind === 'driver.cancelReady' || report.kind === 'driver.toolResult')
      controls.drive();
    if (finishing && ownsTerminal()) {
      liveControls.delete(roleId);
      context.terminalHandled = true;
      context.finishRound();
    }
    return { id, result };
  },
};
