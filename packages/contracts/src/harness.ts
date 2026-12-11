// The translator sees semantic operations and observed data. Only the host holds a
// registered endpoint, the live request and the ability to send an approved frame.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { canonicalJson, readExecutionScope, type ErrorCode, type ExecutionScope, type InstanceAddress } from './base.js';
import type { ActionBinding, ApprovalConsumption, ApprovalDecision } from '../generated/approval/types.js';
import { getValidator } from '../generated/harness/validate.js';
import { getValidator as driverValidator } from '../generated/driver/validate.js';
import { getValidator as roundValidator } from '../generated/round/validate.js';
import type { SpeechDraftReport } from '../generated/round/types.js';
import type * as D from '../generated/driver/types.js';
import type * as H from '../generated/harness/types.js';
import type { AttemptLookup, CommandLookup } from '../generated/intervention/types.js';
import type { Worker } from '../generated/work/types.js';
import type { EndpointRecord, ManagedEndpoint, StreamPosition, TreeOutput } from '../generated/tree/types.js';
import { operations as addedOperations } from '../generated/harness/operations.js';
import { operations as workOperations } from '../generated/work/operations.js';
import { operations as interventionOperations } from '../generated/intervention/operations.js';

export type * from '../generated/harness/types.js';
export { agentEnvironment, agyDataArguments, prepareAgentEnvironment, localAgentNames, officialEnvironment, officialLogin, runWithTestProfileEnv } from './agent-profile.js';
export { loginObservationFor, resolveProfileCapacity, validCapacitySpec, type AccountProbeResult, type LoginObservationCapabilities, type ProfileCapacity, type ProfileCapacitySpec } from './agent-profile.js';
export { schemaFile } from '../generated/harness/operations.js';
export type { HarnessCapabilities, RuntimeIdentity, RoundOpenedV2, HostSession, HandoffStatus } from '../generated/driver/types.js';
export type { MCPConnection } from '../generated/driver/types.js';
// A server from a role's MCP selection as the driver hands it to the vendor: credentials replaced by their values.
// Each driver writes it in its vendor's own form next to RawDesk's own rawdesk.
export type RoleMcpServer =
  | { name: string; transport: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { name: string; transport: 'http'; url: string; headers: Record<string, string> };
type WithoutOtherFields<T, Other> = T & Partial<Record<Exclude<keyof Other, keyof T>, never>>;
export type CloseOccupancyResult =
  | WithoutOtherFields<Worker, H.PlacementReceipt>
  | WithoutOtherFields<H.PlacementReceipt, Worker>;
export type InterruptStatusLookup = (CommandLookup & { attemptId?: never }) | (AttemptLookup & { commandId?: never });

// The existing catalogs continue to describe exactly what their existing handlers
// accept. Register these two expanded descriptors in their place when wiring the
// corresponding harness handlers. CLI and MCP keep the original operation names.
export const operations = {
  ...addedOperations,
  'occupancy.close': { ...workOperations['occupancy.close'],
    description: 'Close a temporary worker (omitting expectedVersion or occupancyGeneration uses its current seat), or end an explicitly selected permanent placement at its observed generation and version.',
    params: '#/definitions/CloseOccupancyParams', result: '#/definitions/CloseOccupancyResult' },
  'occupancy.interruptStatus': { ...interventionOperations['occupancy.interruptStatus'],
    description: 'Read an interruption by original command or attempt.',
    params: 'intervention.json#/definitions/InterruptStatusLookup', result: 'intervention.json#/definitions/InterruptReceipt' },
} as const;

export type OccurrenceInput = Omit<D.OccurrenceInput, 'scope'> & { scope: ExecutionScope }
  & ({ prompt: string } | { reason: string });
export type HarnessInput = D.RoundInput | OccurrenceInput;
export type InputBatch = [HarnessInput, ...HarnessInput[]];
export type OpenRoundV2 = Omit<D.OpenRoundV2, 'inputs'> & { inputs: InputBatch };
export type OpenRound = OpenRoundV2;
export type { AdoptVendorTurn, DeclineVendorTurn, VendorTurnReport } from '../generated/driver/types.js';
// The opening frames a host accepts on its open path: a round with input, or a vendor turn already running.
export type HostOpen = OpenRoundV2 | D.AdoptVendorTurn;
export type OpenedReport = D.RoundOpenedV2;
export type HarnessReport = OpenedReport | D.SubagentReport | D.AccountReport | D.UsageReport | D.FormPending | SpeechDraftReport | D.VendorTurnReport;

const draftValidator = roundValidator('#/definitions/SpeechDraftReport');
export function prepareSpeechDrafts() {
  // The contract catalog compiles lazily. Compile on stream setup, before the first token.
  void draftValidator.schemaEnv;
}
export function isSpeechDraft(report: unknown): report is SpeechDraftReport {
  return draftValidator(report) === true;
}

export type FormAnswer = { fieldId: string } & (
  | { text: string; optionId?: never; credentialRef?: never }
  | { optionId: string; text?: never; credentialRef?: never }
  | { credentialRef: string; text?: never; optionId?: never }
);
export type ExecutionIntent =
  | (Omit<H.SubmitInputIntent, 'inputs'> & { inputs: InputBatch })
  | H.InterveneIntent | H.InterruptIntent | H.StopChildIntent | H.CloseIntent
  | (Omit<H.FormReplyIntent, 'answers'> & { answers: FormAnswer[] }) | H.PermissionReplyIntent;
export type ExecutionFrame = Omit<H.ExecutionFrame, 'intent'> & { intent: ExecutionIntent };

const validFrame = getValidator('#/definitions/ExecutionFrame');
const validOpen = driverValidator('#/definitions/OpenRoundV2');
const validAdopt = driverValidator('#/definitions/AdoptVendorTurn');

// These are the independently read live request, issued reservation and allowed
// payload on the receiving host, never arguments taken from the incoming frame.
export type LiveExecution = Omit<ExecutionFrame, 'kind' | 'header' | 'intent'> & {
  header: Pick<D.FrameHeader, 'requestId'>;
  intent: ExecutionIntent;
  form?: D.FormPending;
  permission?: { basis: 'ownerDecision'; binding: ActionBinding; decision: ApprovalDecision;
    child?: D.SubagentRef; consumption?: ApprovalConsumption; nowMs: number }
    | { basis: 'notListed' | 'ownerAnswer' | 'expired' | 'cancelled' | 'invalid'; request: D.ApprovalPending; child?: D.SubagentRef };
};

// Both frames have already passed their schema, including protocolMajor and requestId.
export type AuthenticatedRoundLink = Pick<D.FrameHeader, 'engineLaunchId' | 'connectionGeneration'> & {
  local: InstanceAddress;
  peer: InstanceAddress;
};

function sameInstance(left: InstanceAddress, right: InstanceAddress): boolean {
  return left.deviceId === right.deviceId && left.instanceId === right.instanceId;
}

function checkBinding(link: AuthenticatedRoundLink, header: D.FrameHeader,
  permit: D.RoundPermit, expected: D.RoundPermit): ErrorCode | undefined {
  if (!sameInstance(header.sender, link.peer) || !sameInstance(header.receiver, link.local)) return 'INSTANCE_MISMATCH';
  if (header.engineLaunchId !== link.engineLaunchId || header.connectionGeneration !== link.connectionGeneration) return 'WRITE_CONFLICT';
  const { execution, round } = permit.binding;
  if (!sameInstance(execution, link.local) || !sameInstance(round.role, link.peer)) return 'INSTANCE_MISMATCH';
  if (permit.binding.worldId !== round.role.worldId) return 'INVALID_ARGUMENT';
  if (!equal(permit, expected)) return 'ACCESS_DENIED';
}

function scopedInputs(permit: D.RoundPermit, inputs: HarnessInput[]) {
  const scope = readExecutionScope(permit.binding.round.role.worldId, permit.binding);
  return inputs.every(input => !('kind' in input) || equal(input.scope, scope));
}

function digest(parameters: unknown): string {
  return createHash('sha256').update(canonicalJson(parameters), 'utf8').digest('hex');
}

export function openRoundDigest({ permit, tree, workspace, inputs }: Pick<OpenRoundV2, 'permit' | 'tree' | 'workspace' | 'inputs'>): string {
  return digest({ permit, tree, workspace, inputs });
}

export function adoptDigest({ permit, tree, workspace, vendorTurnId }: Pick<D.AdoptVendorTurn, 'permit' | 'tree' | 'workspace' | 'vendorTurnId'>): string {
  return digest({ permit, tree, workspace, vendorTurnId });
}

export function hostOpenDigest(frame: HostOpen): string {
  return frame.kind === 'driver.adoptVendorTurn' ? adoptDigest(frame) : openRoundDigest(frame);
}

type CommandIntent = Exclude<ExecutionIntent, { kind: 'permissionReply' | 'formReply' }>;

// Replies carry the digest recorded on the original vendor request.
export function executionDigest({ session, target, permit, originalRequestId, intent }:
  Pick<ExecutionFrame, 'session' | 'target' | 'permit' | 'originalRequestId'> & { intent: CommandIntent }): string {
  return digest({ session, target, permit, originalRequestId, intent });
}

export function checkOpenRound(link: AuthenticatedRoundLink, open: OpenRoundV2,
  expected: Omit<OpenRoundV2, 'header' | 'parameterDigest'> & { originalRequestId: string; parameterDigest?: string }): ErrorCode | undefined {
  if (!validOpen(open)) return 'INVALID_ARGUMENT';
  const error = checkBinding(link, open.header, open.permit, expected.permit);
  if (error) return error;
  if (!equal(open.tree, expected.tree) || open.header.requestId !== expected.originalRequestId) return 'WRITE_CONFLICT';
  if (!equal(open.workspace, expected.workspace) || open.workspace.ownerDeviceId !== link.local.deviceId ||
      open.parameterDigest !== openRoundDigest(expected) ||
      (expected.parameterDigest !== undefined && open.parameterDigest !== expected.parameterDigest) || !equal(open.inputs, expected.inputs) ||
      !scopedInputs(open.permit, open.inputs)) return 'ACCESS_DENIED';
}

// The same checks as checkOpenRound. The vendor turn takes the place of the inputs.
export function checkAdoptVendorTurn(link: AuthenticatedRoundLink, open: D.AdoptVendorTurn,
  expected: Omit<D.AdoptVendorTurn, 'header' | 'parameterDigest' | 'kind'> & { originalRequestId: string; parameterDigest?: string }): ErrorCode | undefined {
  if (!validAdopt(open)) return 'INVALID_ARGUMENT';
  const error = checkBinding(link, open.header, open.permit, expected.permit);
  if (error) return error;
  if (!equal(open.tree, expected.tree) || open.header.requestId !== expected.originalRequestId) return 'WRITE_CONFLICT';
  if (!equal(open.workspace, expected.workspace) || open.workspace.ownerDeviceId !== link.local.deviceId ||
      open.parameterDigest !== adoptDigest(expected) || open.vendorTurnId !== expected.vendorTurnId ||
      (expected.parameterDigest !== undefined && open.parameterDigest !== expected.parameterDigest)) return 'ACCESS_DENIED';
}

export function checkExecutionFrame(link: AuthenticatedRoundLink, frame: ExecutionFrame, live: LiveExecution): ErrorCode | undefined {
  if (!validFrame(frame)) return 'INVALID_ARGUMENT';
  const error = checkBinding(link, frame.header, frame.permit, live.permit);
  if (error) return error;
  if (frame.header.requestId !== live.header.requestId || !equal(frame.session, live.session) || !equal(frame.target, live.target) ||
      !equal(frame.target.round, frame.permit.binding.round) || frame.originalRequestId !== live.originalRequestId) return 'WRITE_CONFLICT';
  if (frame.parameterDigest !== live.parameterDigest || !equal(frame.intent, live.intent)) return 'ACCESS_DENIED';
  if (live.intent.kind !== 'formReply' && live.intent.kind !== 'permissionReply' &&
      frame.parameterDigest !== executionDigest({ ...live, intent: live.intent })) return 'ACCESS_DENIED';
  if (frame.intent.kind === 'submit' && !scopedInputs(frame.permit, frame.intent.inputs)) return 'ACCESS_DENIED';
  if (frame.intent.kind === 'formReply') {
    const form = live.form;
    if (!form || form.vendorRequestId !== frame.originalRequestId || form.parameterDigest !== frame.parameterDigest ||
        !equal(form.target, frame.target) || !equal(form.session, frame.session)) return 'ACCESS_DENIED';
    for (const answer of frame.intent.answers) {
      const field = form.fields.find(field => field.fieldId === answer.fieldId);
      if (!field || (field.kind === 'secret' && !answer.credentialRef) || (field.kind === 'text' && answer.text === undefined) ||
          (field.kind === 'choice' && !field.options?.some(option => option.optionId === answer.optionId))) return 'ACCESS_DENIED';
    }
  }
  if (frame.intent.kind !== 'permissionReply') return;
  const { permission } = live;
  if (!permission || permission.basis !== frame.intent.basis || !equal(permission.child, frame.intent.child)) return 'ACCESS_DENIED';
  if (permission.basis !== 'ownerDecision') {
    const { request } = permission;
    if (permission.basis === 'ownerAnswer' && !request.ownerAsk) return 'ACCESS_DENIED';
    if (request.vendorRequestId !== frame.originalRequestId || request.toolCallId !== frame.intent.toolCallId || request.parameterDigest !== frame.parameterDigest ||
        !equal(request.target, frame.target)) return 'ACCESS_DENIED';
    if (frame.intent.optionId !== undefined) {
      const { optionId, decision } = frame.intent;
      const option = request.options?.find(item => item.optionId === optionId);
      const allows = option?.kind === 'allow_once' || option?.kind === 'allow_always';
      if (!option || allows !== (decision === 'allow')) return 'ACCESS_DENIED';
    }
    if (frame.intent.message !== undefined && frame.intent.basis === 'ownerAnswer' && request.supportsMessage === false) return 'ACCESS_DENIED';
    return;
  }
  const { binding, decision, consumption } = permission;
  if (binding.request.kind !== 'vendor' || binding.request.vendorRequestId !== frame.originalRequestId || binding.request.toolCallId !== frame.intent.toolCallId ||
      !equal(binding.request.target, frame.target) || !equal(binding.originalAction.round, frame.target.round) ||
      !sameInstance(binding.execution, link.local) || binding.parameterDigest !== frame.parameterDigest ||
      binding.actionId !== frame.intent.actionId || decision.actionId !== binding.actionId ||
      decision.decisionId !== frame.intent.decisionId || (decision.outcome === 'approved') !== (frame.intent.decision === 'allow')) return 'ACCESS_DENIED';
  if (frame.intent.decision === 'allow' && (permission.nowMs >= binding.expiresAtMs || !consumption ||
      consumption.actionId !== binding.actionId || consumption.approvalId !== decision.approvalId ||
      consumption.decisionId !== decision.decisionId || consumption.dispatchState !== 'releasedUnconfirmed')) return 'ACCESS_DENIED';
}

// The adapter receives only registered read handles. TreeOutput preserves the
// stream, sequence and fragment boundary supplied by the proxy.
export interface ManagedTransport {
  endpoint: ManagedEndpoint;
  observe(afterSequence: number): AsyncIterable<TreeOutput | EndpointRecord>;
}

export type SessionObservation = HarnessReport
  | D.VendorAccepted | D.InputConsumed | D.CancelReady | D.ApprovalPending | D.VendorReply
  | D.RoundActivity | D.ToolProgress | D.ToolResult | D.DriverUsage | D.RoundTerminal;

type IntentFrame<K extends ExecutionIntent['kind']> = Omit<ExecutionFrame, 'intent'> & { intent: Extract<ExecutionIntent, { kind: K }> };
export type SendEvidence = { state: 'notSent' | 'possiblySent' | 'vendorAccepted'; sourceRef: string };

// Engine-facing operations of a hosted session. A vendor translator contributes
// observations and ExecutionIntents; the host owns these operations and their I/O.
export interface SessionSemantics {
  probe(registration: H.AccountRegistration): Promise<D.HarnessCapabilities>;
  open(frame: OpenRound): Promise<OpenedReport | D.OpenRoundRejected>;
  resume(session: D.HostSession, target: D.VendorRoundRef, positions: readonly StreamPosition[]): Promise<D.DriverCheckpoint>;
  input(frame: IntentFrame<'submit'>): Promise<SendEvidence>;
  intervene(frame: IntentFrame<'intervene'>): Promise<SendEvidence>;
  interrupt(frame: IntentFrame<'interrupt'>): Promise<SendEvidence>;
  stopSubagent(frame: IntentFrame<'stopSubagent'>): Promise<SendEvidence>;
  reply(frame: IntentFrame<'formReply' | 'permissionReply'>): Promise<SendEvidence>;
  observe(session: D.HostSession, after: readonly StreamPosition[]): AsyncIterable<SessionObservation>;
  close(frame: IntentFrame<'close'>): Promise<SendEvidence>;
  reconcile(target: D.VendorRoundRef, originalRequestId: string): Promise<H.Reconciliation>;
}

// The trusted protocol end validates its registered method and the live request,
// consumes the original permit before first input and encodes the permitted intent.
export interface TrustedExecutionPort {
  execute(frame: ExecutionFrame): Promise<SendEvidence>;
}
