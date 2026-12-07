import { replaceProviderHost } from './provider-requests.js';
import { currentBoundaryCredentials, scopedCredentialValue } from './boundary-credentials.js';
import { reconcileReservation } from '@rawdesk/budget/settle';
import { releaseUnsentAttempt } from '@rawdesk/occupancy/attempt';
import { revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';
import { requeueUnsentMail } from './wake.js';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { BroadcastChannel } from 'node:worker_threads';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { CompanyAddress, RoleAddress } from '@rawdesk/contracts/base';
import { openRoundDigest, type OpenRound, type OpenRoundV2 } from '@rawdesk/contracts/harness';
import type { CommandCapabilities, ControlResponse, DriverCheckpoint } from '@rawdesk/contracts/driver';
import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import type { TreeChallenge } from '@rawdesk/contracts/tree';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import type { DraftSink } from '../runtime/round-updates.js';
import { reportWithApprovals } from './approval-commands.js';
import { confirmTree, consumeOpenPermit, injectForOpen } from './dispatch.js';
import { harnessHandshakeAck, hostCommandVersions, InvalidDriverReport } from './ingest.js';
import { ingestControlResponse, lookupIssuedIntervention } from './intervene.js';
import type { LiveControl } from './round-control.js';
import { put, type MailIntent } from './wake.js';

export type RoundMessageContext = ({ state: WriterState } | { writer: WriterState }) & {
  frame: OpenRound;
  challenge: TreeChallenge;
  handshaken: boolean;
  checkpoint?: DriverCheckpoint;
  terminalHandled: boolean;
  intent: MailIntent;
  role: RoleAddress;
  link: AuthenticatedRoundLink;
  budget: Parameters<typeof reportWithApprovals>[2];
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
  observeAccount?(session: import('@rawdesk/contracts/driver').VendorRoundRef): void;
  schedule?(): void;
  finishRound(): void;
}
type RoundReport = Parameters<typeof reportWithApprovals>[5] | ControlResponse;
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
  issuedIntervention(context, { id, params }) {
    requireRoundHandshake(context);
    const { commit, intent, link } = context;
    try {
      const result = commit('execution.lookupIntervention', tx => lookupIssuedIntervention(tx, params, intent.round, link));
      return { id, result };
    } catch {
      // Refusing a stale command or a revoked grant leaves the original round connected.
      return { id, error: 'Issued intervention lookup failed' };
    }
  },
  credentials: roundRequest(({ frame, intent, role, link, credentials, commit, company, root, cliSecret }) => {
    const environment: Record<string, string> = Object.create(null);
    const { businessId } = frame.permit.binding;
    if (businessId !== undefined) commit('execution.inject', tx => injectForOpen(tx, {
      peer: link.peer, round: intent.round, businessId, inject(ref, value) { environment[credentials[ref]!] = value; }
    },
      scope => Object.hasOwn(credentials, scope.credentialRef) ? scopedCredentialValue(company.companyId, scope) : undefined));
    return { ...environment, RAWDESK_SESSION_TOKEN: cliSecret, RAWDESK_INSTANCE: company.instanceId, RAWDESK_INSTANCE_ROOT: root,
      RAWDESK_ROLE: JSON.stringify(role), RAWDESK_WORKSPACE: JSON.stringify(intent.workspace) };
  }),
  consume: roundRequest(({ frame, commit, budget, intent, credentials, db, schedule }, permit) => {
    if (!isDeepStrictEqual(permit, frame.permit)) throw new Error('Wrong open permit');
    const result = commit('execution.consume', tx => {
      const selection = tx.readRow({ domain: 'execution.sessionVersion', id: intent.round.attemptId })?.value;
      if (selection && !selection.replacementTree && !tx.readRow({ domain: 'budget.permitUse', id: permit.permitId }) &&
          !currentBoundaryCredentials(tx, intent.tree.launchId, permit.binding.businessId, intent.execution, credentials)) {
        // The host is blocked here before its checkpoint or first business input.
        tx.apply(reconcileReservation(tx, permit.consumptionId, 'grantChanged/' + permit.permitId).changes);
        tx.apply(releaseUnsentAttempt(tx, intent.round));
        requeueUnsentMail(tx, intent);
        const tokens = db.prepare("SELECT id FROM current_rows WHERE domain='session.token' AND value_json->>'$.tree.launchId'=? AND value_json->>'$.revoked'=0").all(intent.tree.launchId);
        if (tokens.length) tx.apply(revokeSessionTokens(tx, tokens.map(r => String(r.id)), intent.round.sessionId));
        return 'grantChanged';
      }
      return consumeOpenPermit(tx, budget, frame.permit);
    });
    if (result === 'grantChanged') schedule?.();
    return result;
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
    const state = 'state' in context ? context.state : context.writer;
    if (state.relinquished) return { id, error: 'Writer handed off' };
    if (params?.kind === 'driver.checkpoint') {
      const checkpoint = params as DriverCheckpoint;
      if (!driverValidator('#/definitions/DriverCheckpoint')(checkpoint) || !isDeepStrictEqual(checkpoint.tree, intent.tree) || checkpoint.challenge !== challenge.challenge ||
          !isDeepStrictEqual(checkpoint.header, { ...challenge.header, sender: link.peer, receiver: link.local }))
        throw new InvalidDriverReport('Wrong driver checkpoint');
      context.handshaken = true;
      context.checkpoint = checkpoint;
      return { id, result: { handshake: harnessHandshakeAck } };
    }
    requireRoundHandshake(context);
    if (params?.kind === 'driver.commandCapabilities') {
      const report = params as CommandCapabilities;
      const versions = hostCommandVersions(link, context.checkpoint!, report);
      const frame = context.frame;
      if (frame.kind === 'driver.openRoundV2' && !versions['driver.openRoundV2'])
        throw new InvalidDriverReport('Host does not accept the issued occurrence input');
      const parameterDigest = openRoundDigest(frame);
      const issued = commit('execution.hostCommands', tx => {
        const sent = tx.readRow({ domain: 'execution.send', id: intent.round.attemptId })?.value;
        if (!sent || !isDeepStrictEqual(sent.header, frame.header) || sent.parameterDigest !== parameterDigest)
          throw new InvalidDriverReport('Missing issued command');
        replaceProviderHost(tx, intent.round.attemptId, intent.tree, report.driverLaunchId);
        put(tx, { domain: 'execution.hostCommands', id: intent.tree.launchId }, {
          tree: intent.tree, driverLaunchId: report.driverLaunchId, link, commandVersions: versions,
        });
        const v2: OpenRoundV2 = { ...frame, kind: 'driver.openRoundV2', parameterDigest };
        return { originalRequestId: frame.header.requestId, parameterDigest, kind: v2.kind, permit: v2.permit,
          tree: v2.tree, workspace: v2.workspace, inputs: v2.inputs };
      });
      // The original dispatch is an ordinary mail open. V2-capable peers can
      // take that same issued batch with its digest and original request ID.
      return { id, result: { issued, open: (versions['driver.openRoundV2'] ?? 0) >= 1
        ? { ...frame, kind: 'driver.openRoundV2', parameterDigest } : frame } };
    }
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
    if (report.kind === 'driver.roundOpenedV2' || report.kind === 'driver.accountState') context.observeAccount?.(report.target);
    if (report.kind === 'driver.vendorReply' || report.kind === 'driver.subagent' || (report.kind === 'driver.activity' && report.activity.kind === 'backgroundTask'))
      context.schedule?.();
    if (report.kind === 'driver.roundOpened' || report.kind === 'driver.roundOpenedV2') liveControls.set(roleId, controls);
    if (report.kind === 'driver.roundOpened' || report.kind === 'driver.roundOpenedV2' || report.kind === 'driver.cancelReady' || report.kind === 'driver.toolResult')
      controls.drive();
    if (report.kind === 'driver.approvalPending') {
      controls.permissions?.();
      if (context.schedule) setImmediate(context.schedule);
    }
    if (finishing && ownsTerminal()) {
      liveControls.delete(roleId);
      context.terminalHandled = true;
      context.finishRound();
    }
    return { id, result };
  },
};

export function liveRoundReportMessages(drafts: DraftSink): Record<string, RoundMessageHandler> {
  return { async report(context, message) {
    if (message.params?.kind !== 'driver.speechDraft') return roundReportMessages.report!(context, message);
    requireRoundHandshake(context);
    const state = 'state' in context ? context.state : context.writer;
    if (state.relinquished) return { id: message.id, error: 'Writer handed off' };
    await drafts({ report: message.params, tree: context.intent.tree, link: context.link, attemptId: context.intent.round.attemptId });
    return { id: message.id, result: {} };
  } };
}
