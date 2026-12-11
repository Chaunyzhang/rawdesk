import { createHash } from 'node:crypto';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { ApprovalOption, ApprovalPending, TokenUsage, VendorRoundRef, WindowReading } from '@rawdesk/contracts/driver';

export type Fields = Record<string, unknown>;
export function object(value: unknown): Fields | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}
export function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
export type RpcId = string | number;
export interface Prompt {
  target: VendorRoundRef;
  id: RpcId;
  consumptionId: string;
  originalRequestId: string;
  messageIds?: [string, ...string[]];
  seenUpdate: boolean;
  cancelled: boolean;
}
const validOptionKinds = new Set<ApprovalOption['kind']>(['allow_once', 'allow_always', 'reject_once', 'reject_always', 'cancel']);
export type PendingApproval = Omit<ApprovalPending, 'header'>;
export function permissionRequest(id: RpcId, params: Fields, target: VendorRoundRef, sourceRef: string, ownerAsk?: boolean, child?: true) {
  const tool = object(params.toolCall);
  if (id === '' || !nonEmptyString(tool?.toolCallId) || !nonEmptyString(tool.name) || !Array.isArray(params.options)) {
    throw new Error('Invalid session/request_permission toolCall or options');
  }
  const input = object(tool.rawInput ?? tool.args);
  if (!input) throw new Error('Missing session/request_permission toolCall.rawInput');
  const options: ApprovalOption[] = [];
  for (const entry of params.options) {
    const raw = object(entry);
    if (!raw || !nonEmptyString(raw.optionId) || !validOptionKinds.has(raw.kind as ApprovalOption['kind'])) {
      throw new Error('Invalid session/request_permission option');
    }
    const label = nonEmptyString(raw.name) ? raw.name : raw.optionId;
    options.push({
      optionId: raw.optionId,
      label,
      kind: raw.kind as ApprovalOption['kind'],
      ...(typeof raw.description === 'string' && { description: raw.description }),
    });
  }
  const [firstOption, ...restOptions] = options;
  const title = nonEmptyString(tool.title) ? tool.title : undefined;
  // Preserve the JSON-RPC ID type. A server request and a client prompt may have the same ID.
  const report: PendingApproval = { kind: 'driver.approvalPending', vendorRequestId: String(id),
    toolCallId: tool.toolCallId, toolName: tool.name, input, sourceRef, target,
    parameterDigest: createHash('sha256').update(canonicalJson({ tool: tool.name, input })).digest('hex'),
    ...(title !== undefined && { title }),
    supportsMessage: false,
    ...(firstOption && { options: [firstOption, ...restOptions] }),
    ...(ownerAsk && { ownerAsk: true as const }) };
  return { report, id, options: params.options.map(object), ...(child && { child }) };
}

export type AgyPermission = ReturnType<typeof permissionRequest>;

export function permissionResult(request: AgyPermission, decision: 'allow' | 'deny', cancelled: boolean, optionId?: string) {
  if (cancelled) return { outcome: { outcome: 'cancelled' } };
  if (nonEmptyString(optionId)) {
    const exact = request.options.find(item => item?.optionId === optionId);
    if (!exact) throw new Error('Missing ACP permission option ' + optionId);
    return { outcome: { outcome: 'selected', optionId } };
  }
  const kind = decision === 'allow' ? 'allow_once' : 'reject_once';
  const option = request.options.find(item => item?.kind === kind);
  if (!nonEmptyString(option?.optionId)) throw new Error('Missing ACP permission option ' + kind);
  return { outcome: { outcome: 'selected', optionId: option.optionId } };
}

function tokenFields(raw: Fields, names: ReadonlyArray<[keyof TokenUsage, string]>): TokenUsage {
  const tokens: TokenUsage = {};
  for (const [field, key] of names) {
    const value = count(raw[key]);
    if (value !== undefined) tokens[field] = value;
  }
  return tokens;
}

export function promptTerminal(prompt: Prompt, frame: Fields, sourceRef: string) {
  const result = object(frame.result);
  const reason = result?.stopReason;
  const raw = object(result?.usage);
  const error = object(frame.error);
  const directError = error && typeof error.code === 'number' && typeof error.message === 'string' && frame.result === undefined;
  // Unrecognized or conflicting terminal envelopes stay available for reconciliation.
  // Text from an assistant, tool, or banner never reaches this classifier.
  const protocolStop = typeof reason === 'string' &&
    ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(reason);
  const wrappedError = result && ('error' in result || 'error' in (object(result._meta) ?? {}));
  const outcome = directError ? 'provider_error' : protocolStop && !wrappedError && frame.error === undefined ? 'protocol_completed' : 'outcome_unknown';
  const data = object(error?.data);
  const details = object(data?.error)?.details ?? data?.details;
  const fields = Array.isArray(details) ? details.flatMap(detail => {
    const violations = object(detail)?.fieldViolations;
    return Array.isArray(violations) ? violations.flatMap(item =>
      typeof object(item)?.field === 'string' ? [String(object(item)!.field)] : []) : [];
  }) : [];
  if (typeof data?.path === 'string') fields.push(data.path);
  const measured = raw && ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens', 'totalTokens']
    .some(key => count(raw[key]) !== undefined);
  const usage = measured && frame.error === undefined ? {
    sourceId: JSON.stringify(['agy.prompt', prompt.target.vendorSessionId, prompt.target.vendorConnectionGeneration,
      prompt.target.round.attemptId, prompt.id]),
    consumptionId: prompt.consumptionId,
    tokens: tokenFields(raw, [['input', 'inputTokens'], ['output', 'outputTokens'], ['cacheRead', 'cachedReadTokens'],
      ['cacheCreation', 'cachedWriteTokens']]), raw,
  } : undefined;
  return { kind: 'terminal' as const, target: prompt.target, requestId: prompt.id, originalRequestId: prompt.originalRequestId, sourceRef, outcome, reason,
    usage, missing: usage ? undefined : reason === 'cancelled' ? 'cancelledWithoutUsage' : 'missingUsage',
    fieldPaths: fields, rawResponse: frame };
}

// Supplementary model-step evidence. Callers use this only for steps belonging
// to the requested turn, never as a second charge alongside its prompt total.
export class TranscriptSteps {
  private seen = new Set<string>();
  observe(transcriptId: string, step: Fields) {
    const index = count(step.step_index);
    if (index === undefined || step.source !== 'MODEL' || !nonEmptyString(step.model)) return;
    const tokens = tokenFields(step, [['input', 'input_tokens'], ['output', 'output_tokens'], ['cacheRead', 'cache_read_tokens'],
      ['cacheCreation', 'cache_write_tokens']]);
    if (!Object.keys(tokens).length) return;
    const sourceId = JSON.stringify(['agy.transcript', transcriptId, index]);
    if (this.seen.has(sourceId)) return;
    this.seen.add(sourceId);
    return { sourceId, stepIndex: index, model: step.model, tokens };
  }
}

// Zero-turn usage probe per measured version. 1.5.27 rejects --app-data-dir on usage;
// it uses its default data directory under the launch HOME and the login that HOME reaches.
export function quotaArguments(verifiedExecutableVersion: string) {
  if (verifiedExecutableVersion === '1.5.27') return ['usage', '--json'] as const;
  throw new Error('No zero-turn usage probe evidence for this executable version');
}
export function quotaWindows(snapshot: Fields, accountRef: string, observedAtMs: number, sourceRef: string) {
  const command = object(snapshot.command);
  const groups = object(command?.data)?.groups;
  if (snapshot.status !== 'SUCCESS' || snapshot.num_turns !== 0 || command?.name !== 'usage' || !Array.isArray(groups)) {
    throw new Error('Expected a successful zero-turn agy usage snapshot');
  }
  return groups.flatMap(entry => {
    const group = object(entry);
    if (!nonEmptyString(group?.name) || !Array.isArray(group.buckets)) throw new Error('Invalid usage group');
    const modelGroup = group.name;
    return group.buckets.map((entry: unknown) => {
      const bucket = object(entry);
      const fraction = bucket?.remaining_fraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1 ||
          !nonEmptyString(bucket?.id) || !nonEmptyString(bucket.window) || !nonEmptyString(bucket.reset_time)) {
        throw new Error('Invalid usage bucket');
      }
      const reading: WindowReading = { accountRef, windowId: JSON.stringify([modelGroup, bucket.id, bucket.window]),
        usedBps: Math.round((1 - fraction) * 10000), basis: { kind: 'reported', observedAtMs, sourceRef } };
      return { modelGroup, bucketId: bucket.id, window: bucket.window, resetTime: bucket.reset_time, remainingFraction: fraction, reading };
    });
  });
}

export type Observation =
  | ReturnType<typeof promptTerminal>
  | Omit<import('@rawdesk/contracts/driver').VendorAccepted, 'header'>
  | { kind: 'missingTerminal'; target: VendorRoundRef; requestId: RpcId; reason: string }
  | { kind: 'driver.cancelReady'; target: VendorRoundRef; evidenceRef: string }
  | { kind: 'permission'; request: PendingApproval; childSessionId?: string }
  | { kind: 'update'; sessionId: string; target?: VendorRoundRef; update: Fields; sourceRef: string; subagentTool?: true }
  | { kind: 'contextUsage'; sessionId: string; update: Fields; sourceRef: string }
  | { kind: 'history'; sessionId: string; sourceRef: string }
  | { kind: 'control'; method: string; frame: Fields; sourceRef: string }
  | { kind: 'response'; method: string; id: RpcId; frame: Fields; sourceRef: string }
  | { kind: 'diagnostic'; text: string; sourceRef: string }
  | { kind: 'reconcile'; reason: string };
