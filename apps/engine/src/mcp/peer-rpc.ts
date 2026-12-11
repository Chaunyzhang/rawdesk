import { isDeepStrictEqual as equal } from 'node:util';
import type { CommandError, InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, checkWorkspaceCommand, sameInstance } from '@rawdesk/contracts/devices';
import { checkRemoteRpcLookup, checkRemoteSessionRpc, type RemoteRoundRef, type RemoteSessionRPC,
  type RemoteSessionRPCLookup, type RemoteSessionRPCReply } from '@rawdesk/contracts/devices/execution';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { registerSessionToken, revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { seatExecutionScope } from '@rawdesk/occupancy/accounts';
import { readWorldTrust } from '@rawdesk/privacy/device-trust';
import { localFailure } from '@rawdesk/device-transport/local';
import { authenticated, launchRef, type Launch, type PeerLink } from '../execution/peer-placement.js';
import { put } from '../execution/wake.js';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import type { createSessionIdentity } from './identity.js';
import { callSessionTool, sessionHttpReply, type createSessionTools, type SessionTargetCheck } from './server.js';

type TokenDigests = { cli: string; mcp: string };
const bindingRef = (id: string) => ({ domain: 'execution.remoteSession', id });
const digest = /^[a-f0-9]{64}$/;
const validRpc = getValidator('#/definitions/RemoteSessionRpc') as (value: unknown) => value is RemoteSessionRPC;
const validLookup = getValidator('#/definitions/RemoteSessionRpcLookup') as (value: unknown) => value is RemoteSessionRPCLookup;
const validError = baseValidator('#/definitions/CommandError') as (value: unknown) => value is CommandError;

export function registerPeerSession(tx: WriteTransaction, launch: Launch, cli: unknown, mcp: unknown) {
  const { round, execution, scope, worldId, scopeId } = launch.permit.binding;
  const ref = bindingRef(round.attemptId), prior = tx.readRow(ref);
  if (cli === undefined && mcp === undefined && !prior) return; // A Task-17 executor can still open its round.
  if (typeof cli !== 'string' || typeof mcp !== 'string' || !digest.test(cli) || !digest.test(mcp) || cli === mcp)
    throw localFailure('INVALID_ARGUMENT', launch.header.requestId);
  const tokens: TokenDigests = { cli, mcp };
  if (prior) {
    if (!equal(prior.value, tokens)) throw localFailure('WRITE_CONFLICT', launch.header.requestId);
    return;
  }
  const tokenScope = seatExecutionScope(
    round.role,
    { scope, worldId, ...(scope === 'node' && scopeId !== undefined && { scopeId }) },
  );
  const binding = { role: round.role, execution, occupancyGeneration: round.occupancyGeneration, sessionId: round.sessionId,
    tree: launch.tree, ...tokenScope };
  tx.apply(registerSessionToken(binding, cli));
  tx.apply(registerSessionToken(binding, mcp));
  put(tx, ref, tokens);
}

export function revokePeerSession(tx: WriteTransaction, origin: RemoteRoundRef) {
  const tokens = tx.readRow(bindingRef(origin.round.attemptId))?.value as TokenDigests | undefined;
  if (tokens) tx.apply(revokeSessionTokens(tx, [tokens.cli, tokens.mcp], origin.round.sessionId));
}

export function workspaceAuthority(tx: Pick<TransactionReader, 'world' | 'readRow'>, command: WireCommandEnvelope) {
  const check = checkWorkspaceCommand(command.target, command);
  if (check) throw localFailure(check, command.commandId);
  function verify(holder: InstanceAddress) {
    if (sameInstance(holder, tx.world)) return;
    const trust = readWorldTrust(tx, holder);
    if (!trust?.paired || !sameInstance(trust.peer.address, holder)) throw localFailure('ACCESS_DENIED', command.commandId);
    const world = trust.peer.mode === 'world' ? { ...holder, worldId: trust.peer.worldId! } : tx.world;
    const problem = checkPeerIdentity(trust.peer, trust.peer, world);
    if (problem) throw localFailure(problem, command.commandId);
  }
  verify(command.target);
  if (command.method === 'workspaces.transfer') verify((command.params.destination as { holder: InstanceAddress }).holder);
}

export function sessionWorkspaceAuthority(commit: Commit): SessionTargetCheck {
  return (command, session) => commit('execution.sessionWorkspaceTarget', tx => {
    if (session.role.worldId !== tx.world.worldId || !sameInstance(session.role, tx.world))
      throw localFailure('ACCESS_DENIED', command.commandId);
    workspaceAuthority(tx, command);
  });
}

type ReceiptIdentity = Pick<RemoteSessionRPC, 'origin' | 'originalRequestId' | 'parameterDigest'>;
type RpcReceipt = ReceiptIdentity & ({ state: 'inProgress' } | { state: 'replied'; replyBase64: string });

function receiptKey({ origin: { round, tree, execution }, originalRequestId }: ReceiptIdentity) {
  return { domain: 'execution.remoteRpc', id: JSON.stringify([
    execution.deviceId, execution.instanceId, round.role.roleId, round.occupancyGeneration, round.sessionId,
    round.attemptId, tree.treeId, tree.treeGeneration, tree.launchId, originalRequestId,
  ]) };
}

function reply(frame: RemoteSessionRPC | RemoteSessionRPCLookup, evidence: Omit<RemoteSessionRPCReply['outcome'], keyof ReceiptIdentity>): RemoteSessionRPCReply {
  const { header, origin, originalRequestId, parameterDigest } = frame;
  return { kind: 'execution.rpcReply', header: { ...header, sender: header.receiver, receiver: header.sender },
    outcome: { ...evidence, origin, originalRequestId, parameterDigest } as RemoteSessionRPCReply['outcome'] };
}

export function peerRpcWriter({ commit, state, tools, sessions }: {
  commit: Commit; state: WriterState; tools: ReturnType<typeof createSessionTools>; sessions: ReturnType<typeof createSessionIdentity>;
}) {
  const available = () => state.active && !state.relinquished && !state.closing;
  const verifyWorkspace = sessionWorkspaceAuthority(commit);
  function binding(tx: TransactionReader, link: PeerLink, claimed: RemoteRoundRef) {
    if (!authenticated(tx, link.execution, link)) throw localFailure('ACCESS_DENIED');
    const launch = tx.readRow(launchRef(claimed.round.attemptId))?.value as Launch | undefined;
    if (!launch) throw localFailure('NOT_FOUND');
    const { round, execution } = launch.permit.binding;
    return { tree: launch.tree, round, execution };
  }
  function ready() {
    if (!available()) throw localFailure('HOST_OFFLINE');
  }
  function peerRpcLookup({ frame, link }: { frame: unknown; link: PeerLink }) {
    ready();
    if (!validLookup(frame)) throw localFailure('INVALID_ARGUMENT');
    return commit('execution.lookupRemoteRpc', tx => {
      const origin = binding(tx, link, frame.origin);
      const prior = tx.readRow(receiptKey(frame))?.value as RpcReceipt | undefined;
      const problem = checkRemoteRpcLookup(link, origin, frame, prior);
      if (problem) throw localFailure(problem, frame.originalRequestId);
      if (!prior) return reply(frame, { state: 'notReceived', code: 'NOT_FOUND' });
      if (prior.state === 'inProgress') throw localFailure('EFFECT_UNKNOWN', frame.originalRequestId);
      return reply(frame, { state: 'replied', replyBase64: prior.replyBase64 });
    });
  }
  async function peerRpc({ frame, link }: { frame: unknown; link: PeerLink }) {
    ready();
    if (!validRpc(frame)) throw localFailure('INVALID_ARGUMENT');
    const id = frame.originalRequestId;
    const key = receiptKey(frame);
    const begun = commit('execution.beginRemoteRpc', tx => {
      const origin = binding(tx, link, frame.origin);
      const { round } = origin;
      const problem = checkRemoteSessionRpc(link, origin, frame, sessions.authenticate);
      if (problem) throw localFailure(problem, id);
      const tokens = tx.readRow(bindingRef(round.attemptId))?.value as TokenDigests | undefined;
      const token = tokens?.[frame.via];
      const seat = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
      const attempt = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId })?.value;
      if (attempt?.state === 'released' || attempt?.state === 'terminated') throw localFailure('ACCESS_DENIED', id);
      if (!token || (frame.via === 'cli' && token !== frame.tokenDigest) || seat?.attemptId !== round.attemptId ||
          seat.sessionId !== round.sessionId || seat.occupancyGeneration !== round.occupancyGeneration)
        throw localFailure('ACCESS_DENIED', id);
      const session = sessions.authenticate(token, link.execution);
      if (!session || !equal(session.tree, origin.tree) || !equal(session.role, round.role) ||
          session.sessionId !== round.sessionId || session.occupancyGeneration !== round.occupancyGeneration) {
        tools.forgetSession(token);
        throw localFailure('ACCESS_DENIED', id);
      }
      const prior = tx.readRow(key)?.value as RpcReceipt | undefined;
      if (prior) {
        if (prior.parameterDigest !== frame.parameterDigest || !equal(prior.origin, frame.origin)) throw localFailure('WRITE_CONFLICT', id);
        if (prior.state === 'inProgress') throw localFailure('EFFECT_UNKNOWN', id);
        return { prior };
      }
      const identity = { origin: frame.origin, originalRequestId: id, parameterDigest: frame.parameterDigest };
      put(tx, key, { ...identity, state: 'inProgress' });
      return { identity, session };
    });
    if (begun.prior) return reply(frame, { state: 'replied', replyBase64: begun.prior.replyBase64 });
    try {
      let replyBase64: string;
      if (frame.via === 'mcp') {
        replyBase64 = await sessionHttpReply(tools, { commandId: id, bytesBase64: frame.bytesBase64! },
          path => path === begun.session.tokenDigest ? sessions.authenticate(path, link.execution) : undefined, verifyWorkspace);
      } else {
        const result = await callSessionTool(tools, frame.command!, begun.session, verifyWorkspace).then(value => ({ ok: true, value }),
          (reason: { error?: unknown; hint?: unknown }) => {
            const known = validError(reason?.error);
            return {
              ok: false,
              error: known ? reason.error : localFailure('EFFECT_UNKNOWN', id).error,
              ...(known && typeof reason?.hint === 'string' && { hint: reason.hint }),
            };
          });
        replyBase64 = Buffer.from(JSON.stringify(result)).toString('base64');
      }
      ready();
      commit('execution.completeRemoteRpc', tx => put(tx, key, { ...begun.identity, state: 'replied', replyBase64 }));
      return reply(frame, { state: 'replied', replyBase64 });
    } catch {
      // Admission is durable at this point, even if execution or confirmation failed.
      throw localFailure('EFFECT_UNKNOWN', id);
    }
  }
  return { peerRpc, peerRpcLookup, peerRpcLink() { ready(); return { ready: true }; } };
}
