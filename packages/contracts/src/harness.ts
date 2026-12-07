// The translator sees semantic operations and observed data. Only the host holds a
// registered endpoint, the live request and the ability to send an approved frame.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { canonicalJson, readExecutionScope, type ErrorCode, type ExecutionScope, type InstanceAddress } from './base.js';
import { resumeEvidenceReportVersion, splitOpenedEvidence } from './session-resume.js';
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
export { agentEnvironment, prepareAgentEnvironment, localAgentNames, officialEnvironment, officialLogin } from './agent-profile.js';
export { loginObservationFor, type AccountProbeResult, type LoginObservationCapabilities } from './agent-profile.js';
export { schemaFile } from '../generated/harness/operations.js';
export type { HarnessCapabilities, RuntimeIdentity, RoundOpenedV2, HostSession, HandoffStatus } from '../generated/driver/types.js';
type WithoutOtherFields<T, Other> = T & Partial<Record<Exclude<keyof Other, keyof T>, never>>;
export type CloseOccupancyResult<View extends 'legacy' | 'wire' = 'legacy'> =
  | WithoutOtherFields<Worker<View>, H.PlacementReceipt>
  | WithoutOtherFields<H.PlacementReceipt, Worker<View>>;
export type InterruptStatusLookup = (CommandLookup & { attemptId?: never }) | (AttemptLookup & { commandId?: never });

// The existing catalogs continue to describe exactly what their existing handlers
// accept. Register these two expanded descriptors in their place when wiring the
// corresponding harness handlers. CLI and MCP keep the original operation names.
export const operations = {
  ...addedOperations,
  'occupancy.close': { ...workOperations['occupancy.close'],
    description: 'Close the selected worker or permanent placement at its observed generation.',
    params: '#/definitions/CloseOccupancyParams', result: '#/definitions/CloseOccupancyResult' },
  'occupancy.interruptStatus': { ...interventionOperations['occupancy.interruptStatus'],
    description: 'Read an interruption by original command or attempt.',
    params: 'intervention.json#/definitions/InterruptStatusLookup', result: 'intervention.json#/definitions/InterruptReceipt' },
} as const;

export type OccurrenceInput = Omit<D.OccurrenceInput, 'scope'> & { scope: ExecutionScope }
  & ({ prompt: string } | { reason: string });
export type HarnessInput = D.RoundInput | OccurrenceInput;
export type InputBatch = [HarnessInput, ...HarnessInput[]];
export type OpenRoundV2 = Omit<D.OpenRoundV2<'wire'>, 'inputs'> & { inputs: InputBatch };
export type OpenRound = D.OpenRound<'wire'> | OpenRoundV2;
export type OpenedReport = D.RoundOpened | D.RoundOpenedV2;
export type HarnessReport = OpenedReport | D.CommandCapabilities | D.SubagentReport | D.AccountReport | D.UsageReport | D.FormPending | SpeechDraftReport;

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
export type ExecutionFrame = Omit<H.ExecutionFrame<'wire'>, 'intent'> & { intent: ExecutionIntent };

type Versions = Readonly<Record<string, number>>;

// A retained batch keeps the occurrence ID and mailbox inputs together. Only
// the host on this authenticated connection may advertise driver.openRoundV2.
type OpenDelivery = { state: 'ready'; frame: OpenRound } | { state: 'pending'; frame: OpenRoundV2 };
type IntentDelivery = { state: 'ready' | 'pending' | 'legacy' | 'unsupported'; frame: ExecutionFrame };
export function commandForPeer(frame: OpenRoundV2, commandVersions?: Versions): OpenDelivery;
export function commandForPeer(frame: ExecutionFrame, commandVersions?: Versions): IntentDelivery;
export function commandForPeer(frame: OpenRoundV2 | ExecutionFrame, commandVersions?: Versions): OpenDelivery | IntentDelivery {
  const acceptsOccurrence = (commandVersions?.['driver.openRoundV2'] ?? 0) >= 1;
  if (frame.kind === 'harness.execute') {
    const needsOccurrence = frame.intent.kind === 'submit' && frame.intent.inputs.some(input => 'kind' in input);
    const acceptsExecute = (commandVersions?.[frame.kind] ?? 0) >= 1;
    if (needsOccurrence && (!acceptsExecute || !acceptsOccurrence)) return { state: 'pending', frame };
    if (acceptsExecute) return { state: 'ready', frame };
    // Keep the original target and request for the existing control path. Stage-1
    // has no single-child stop, child-scoped approval or ordinary form answer.
    const { intent } = frame;
    if (intent.kind === 'stopSubagent' || intent.kind === 'formReply' || (intent.kind === 'permissionReply' && intent.child)) {
      return { state: 'unsupported', frame };
    }
    return { state: 'legacy', frame };
  }
  if (acceptsOccurrence) return { state: 'ready', frame };
  const [first, ...rest] = frame.inputs;
  const mail = (input: HarnessInput): input is D.RoundInput => 'messageId' in input;
  const { binding } = frame.permit;
  if (binding.businessId && binding.scope === undefined && binding.worldId === undefined && mail(first) && rest.every(mail)) {
    const { parameterDigest, ...legacy } = frame;
    return { state: 'ready', frame: { ...legacy, kind: 'driver.openRound', inputs: [first, ...rest] } };
  }
  return { state: 'pending', frame };
}

// A host drains supplemental reports only to a peer that advertised them.
// Retain a v2-only open for reconciliation if its required legacy facts are
// missing. Never substitute the desired model, CLI version or submitted settings.
type ReportDelivery = { state: 'send'; report: HarnessReport } | { state: 'localOnly' }
  | { state: 'retainLocally'; report: OpenedReport | D.FormPending };
export function reportForPeer(report: HarnessReport, reportVersions?: Versions): ReportDelivery {
  const acceptsLegacy = reportVersions === undefined || (reportVersions['driver.roundOpened'] ?? 0) >= 1;
  const version = reportVersions?.[report.kind] ?? 0;
  if (version >= 1 || (report.kind === 'driver.roundOpened' && acceptsLegacy)) {
    if (report.kind === 'driver.roundOpenedV2' && report.resumeEvidence !== undefined) {
      // A lost ACK may cross an upgrade or rollback. The ledger compares the
      // complete fact on replay, so each representation needs its own stable ID.
      if (version >= resumeEvidenceReportVersion) {
        const requestId = JSON.stringify([report.kind, report.header.requestId, resumeEvidenceReportVersion]);
        return { state: 'send', report: { ...report, header: { ...report.header, requestId } } };
      }
      report = splitOpenedEvidence(report).opened;
    }
    // The legacy writer keys its opened receipt by the original open ID. Keep
    // the richer fact under a different stable ID, including after a lost ACK.
    if (report.kind === 'driver.roundOpenedV2' && report.header.requestId === report.openRequestId) {
      return { state: 'send', report: { ...report, header: {
        ...report.header, requestId: JSON.stringify([report.kind, report.openRequestId]),
      } } };
    }
    return { state: 'send', report };
  }
  if (report.kind === 'driver.formPending' || report.kind === 'driver.roundOpened') return { state: 'retainLocally', report };
  if (report.kind !== 'driver.roundOpenedV2') return { state: 'localOnly' };
  if (!acceptsLegacy || !report.runtime.actualDriverVersion || !report.actualModel || report.settings?.state !== 'effective') {
    return { state: 'retainLocally', report };
  }
  return { state: 'send', report: { kind: 'driver.roundOpened', header: { ...report.header, requestId: report.openRequestId },
    tree: report.session.tree, target: report.target,
    workspaceIdentity: report.workspaceIdentity, actualModel: report.actualModel,
    actualAccountRef: report.runtime.accountRef, actualAccountConfigVersion: report.runtime.accountConfigVersion,
    actualSettingsVersion: report.settings.settingsVersion, actualDriverVersion: report.runtime.actualDriverVersion } };
}

const validFrame = getValidator('#/definitions/ExecutionFrame');
const validOpen = driverValidator('#/definitions/OpenRoundV2');

// These are the independently read live request, issued reservation and allowed
// payload on the receiving host, never arguments taken from the incoming frame.
export type LiveExecution = Omit<ExecutionFrame, 'kind' | 'header' | 'intent'> & {
  header: Pick<D.FrameHeader, 'requestId'>;
  intent: ExecutionIntent;
  form?: D.FormPending;
  permission?: { basis: 'ownerDecision'; binding: ActionBinding<'wire'>; decision: ApprovalDecision;
    child?: D.SubagentRef; consumption?: ApprovalConsumption; nowMs: number }
    | { basis: 'notListed' | 'expired' | 'cancelled' | 'invalid'; request: D.ApprovalPending; child?: D.SubagentRef };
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
  permit: D.RoundPermit<'wire'>, expected: D.RoundPermit<'wire'>): ErrorCode | undefined {
  if (!sameInstance(header.sender, link.peer) || !sameInstance(header.receiver, link.local)) return 'INSTANCE_MISMATCH';
  if (header.engineLaunchId !== link.engineLaunchId || header.connectionGeneration !== link.connectionGeneration) return 'WRITE_CONFLICT';
  const { execution, round } = permit.binding;
  if (!sameInstance(execution, link.local) || !sameInstance(round.role, link.peer)) return 'INSTANCE_MISMATCH';
  if (permit.binding.worldId !== undefined && permit.binding.worldId !== round.role.worldId) return 'INVALID_ARGUMENT';
  if (!equal(permit, expected)) return 'ACCESS_DENIED';
}

function scopedInputs(permit: D.RoundPermit<'wire'>, inputs: HarnessInput[]) {
  const scope = readExecutionScope(permit.binding.round.role.worldId, permit.binding);
  return inputs.every(input => !('kind' in input) || equal(input.scope, scope));
}

function digest(parameters: unknown): string {
  return createHash('sha256').update(canonicalJson(parameters), 'utf8').digest('hex');
}

export function openRoundDigest({ permit, tree, workspace, inputs }: Pick<OpenRoundV2, 'permit' | 'tree' | 'workspace' | 'inputs'>): string {
  return digest({ permit, tree, workspace, inputs });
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
    if (request.vendorRequestId !== frame.originalRequestId || request.toolCallId !== frame.intent.toolCallId || request.parameterDigest !== frame.parameterDigest ||
        !equal(request.target, frame.target)) return 'ACCESS_DENIED';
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

export type SessionObservation = Exclude<HarnessReport, D.CommandCapabilities>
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
