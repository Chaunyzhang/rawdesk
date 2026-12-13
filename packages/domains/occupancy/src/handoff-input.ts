import { createHash } from 'node:crypto';
import { canonicalJson, type RoleAddress } from '@rawdesk/contracts/base';
import type { Source } from '@rawdesk/contracts/original';
import type { ArtifactVersionRef, ResolvedWorkspace } from '@rawdesk/contracts/work';
import { calibrationScale, type ContextCalibration } from './context-calibration.js';

export { calibrationFor, calibrationScale, type ContextCalibration } from './context-calibration.js';

export type HandoffSource =
  | ({ kind: 'original' } & Source)
  | ({ kind: 'round'; role: RoleAddress; attemptId: string } & Source)
  | { kind: 'artifact'; ref: ArtifactVersionRef }
  | { kind: 'todo'; assignmentId: string; todoId: string; field: 'acceptance' | 'status' }
  | { kind: 'blindReply'; conversationId: string; replyId: string };

export type HandoffMaterial =
  | { source: HandoffSource; body: string }
  | { source: HandoffSource; historicalApproval: true }
  | { source: Extract<HandoffSource, { kind: 'artifact' }>; byteLength: number; commit: string; workspace: ResolvedWorkspace };

const order = {
  correction: 0, constraint: 1, objective: 2, revision: 2, pending: 3, progress: 3,
  interaction: 4, interrupted: 4, tool: 5, file: 5, approval: 5,
} as const;

export type HandoffMaterialKind = keyof typeof order;
type Block = { kind: HandoffMaterialKind; sources: readonly HandoffSource[]; correctionTopic?: string };
export type HandoffCandidate = Block & (
  | { items: readonly HandoffMaterial[]; sequence: number }
  | { reason: 'unavailable' | 'notTransferable' }
);
const sourceMethods = {
  original: 'memory.graph', round: 'conversation.readRounds', artifact: 'artifacts.read',
  blindReply: 'conversation.read', todo: 'assignments.read',
} as const;
type Omission = Pick<Block, 'kind' | 'sources'> & {
  reason: 'unavailable' | 'notTransferable' | 'superseded' | 'duplicate' | 'capacity';
  entries: readonly { source: HandoffSource; method: typeof sourceMethods[keyof typeof sourceMethods] }[];
};

export interface HandoffBaseInput {
  settings: string;
  settingsVersion: string;
  mailbox: RoleAddress;
  memoryTools: readonly string[];
}

export interface CarryTarget {
  configurationDigest: string;
  contextTokens: number;
  outputReserveTokens: number;
  estimateMarginTokens: number;
  toolDescriptions: string;
  // The mailbox and memory instructions with their separators, as they reach the vendor after the tools.
  mailboxDescriptions?: string;
  calibration?: ContextCalibration;
}

export interface HandoffEncoder {
  version: string;
  count(text: string): number;
}

type Carry = {
  handoffId: string;
  sourceWatermark: number;
  target: CarryTarget;
  input: HandoffBaseInput;
  candidates: readonly HandoffCandidate[];
};

export function clearHandoffInput({ settings, settingsVersion, mailbox, memoryTools }: HandoffBaseInput) {
  return { mode: 'clear' as const, settings, settingsVersion, mailbox, memoryTools };
}

// ASCII bytes and non-ASCII code points, each at its calibrated rate, rounded up in integers.
export function estimateTokens(text: string, calibration: ContextCalibration) {
  return Math.ceil(scaledTokens(text, calibration) / calibrationScale);
}

function scaledTokens(text: string, { asciiScaled, nonAsciiScaled }: ContextCalibration) {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if (char.codePointAt(0)! < 128) ascii++;
    else other++;
  }
  return ascii * asciiScaled + other * nonAsciiScaled;
}

// A target encoder counts exactly. Otherwise a calibrated estimate, and without one UTF-8 bytes.
function calibrationOf(target: CarryTarget, encoder?: HandoffEncoder) {
  return encoder ? undefined : target.calibration;
}

function counter(encoder?: HandoffEncoder, calibration?: ContextCalibration) {
  return (text: string) => encoder ? encoder.count(text) : calibration ? estimateTokens(text, calibration) : Buffer.byteLength(text, 'utf8');
}

export function measurementUnit(target?: CarryTarget, encoder?: HandoffEncoder) {
  return encoder?.version ?? target?.calibration?.version ?? 'utf8-bytes-v1';
}

function measurementOf(target: CarryTarget, encoder?: HandoffEncoder) {
  return encoder
    ? { kind: 'encoder' as const, version: encoder.version }
    : { kind: 'estimate' as const, version: measurementUnit(target), risk: 'targetTokenizerUnknown' as const };
}

// The successor's context less the vendor's own opening, its settings, tool descriptions, output reserve and estimate margin.
// Calibrated, the tool list and the mailbox instructions are estimated separately; otherwise they are counted as one text.
function reservedFor(target: CarryTarget, input: HandoffBaseInput, encoder?: HandoffEncoder) {
  const calibration = calibrationOf(target, encoder);
  const count = counter(encoder, calibration);
  const mailbox = target.mailboxDescriptions ?? '';
  const settingsTokens = count(input.settings);
  const toolsTokens = calibration ? count(target.toolDescriptions) + count(mailbox) : count(target.toolDescriptions + mailbox);
  const estimateMarginTokens = encoder ? 0 : target.estimateMarginTokens;
  const openingTokens = calibration?.openingTokens ?? 0;
  return { settingsTokens, toolsTokens, estimateMarginTokens, ...(calibration && { openingTokens }),
    reserved: openingTokens + settingsTokens + toolsTokens + target.outputReserveTokens + estimateMarginTokens };
}

// The heading that precedes the outgoing Agent's reply in the successor's first prompt. It is measured with the reply.
export const summaryTitle = '交接摘要（上一任 Agent 在原会话写的进度和下一步）\n';

// Length the outgoing Agent may use for its reply, in the same units the final check uses.
export function summaryRoom(target: CarryTarget, input: HandoffBaseInput, encoder?: HandoffEncoder) {
  return target.contextTokens - reservedFor(target, input, encoder).reserved - counter(encoder, calibrationOf(target, encoder))(summaryTitle);
}

// A large native context window is not a request for a long recap.
export const summaryReplyLimit = 4096;

type SummaryReply = { handoffId: string; target: CarryTarget; input: HandoffBaseInput; reply: string };

// The whole reply, with its heading, either fits the successor or the handoff fails. It is never cut.
export function summaryHandoffInput({ handoffId, target, input, reply }: SummaryReply, encoder?: HandoffEncoder) {
  if (!reply.trim()) return { ok: false as const, reason: 'emptyReply' as const };
  const count = counter(encoder, calibrationOf(target, encoder));
  const { settingsTokens, toolsTokens, estimateMarginTokens, openingTokens, reserved } = reservedFor(target, input, encoder);
  const { configurationDigest, contextTokens, outputReserveTokens } = target;
  const body = summaryTitle + reply;
  const materialTokens = count(body);
  if (count(reply) > summaryReplyLimit) return { ok: false as const, reason: 'inputTooLarge' as const,
    neededTokens: count(reply), availableTokens: summaryReplyLimit };
  if (reserved + materialTokens > contextTokens) return { ok: false as const, reason: 'inputTooLarge' as const,
    neededTokens: reserved + materialTokens, availableTokens: contextTokens };
  const material = { mode: 'summary' as const, handoffId, configurationDigest, measurement: measurementOf(target, encoder),
    budget: { contextTokens, ...(openingTokens !== undefined && { openingTokens }), settingsTokens, toolsTokens, outputReserveTokens,
      estimateMarginTokens, materialTokens },
    input: { ...clearHandoffInput(input), mode: 'summary' as const, body } };
  return { ok: true as const, ...material, digest: createHash('sha256').update(canonicalJson(material)).digest('hex') };
}

const carryTitle = '交接材料（历史审批引用不授予权限）\n';
const optionalUnits = 8192;
const optionalBytes = 24 * 1024;

export function carryHandoffInput({ handoffId, sourceWatermark, target, input, candidates }: Carry, encoder?: HandoffEncoder) {
  const count = counter(encoder, calibrationOf(target, encoder));
  const { configurationDigest, contextTokens, outputReserveTokens } = target;
  const { settingsTokens, toolsTokens, estimateMarginTokens, openingTokens, reserved } = reservedFor(target, input, encoder);
  const remaining = contextTokens - reserved;
  if (remaining < 0) return { ok: false as const, code: 'HANDOFF_INPUT_TOO_LARGE' as const, neededTokens: reserved,
    availableTokens: contextTokens, sources: [] };
  const measurement = measurementOf(target, encoder);
  const omissions: Omission[] = [];
  function omit({ kind, sources }: Block, reason: Omission['reason']) {
    omissions.push({ kind, sources, reason, entries: sources.map(source => ({ source, method: sourceMethods[source.kind] })) });
  }
  const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const ordered = candidates.map(candidate => ({ candidate, key: canonicalJson(candidate.sources.map(canonicalJson).sort()),
    tie: 'reason' in candidate ? candidate.reason : candidate.correctionTopic ?? '',
    sequence: 'sequence' in candidate ? candidate.sequence : -1 }));
  ordered.sort((a, b) => order[a.candidate.kind] - order[b.candidate.kind] || b.sequence - a.sequence ||
    byText(a.key, b.key) || byText(a.candidate.kind, b.candidate.kind) || byText(a.tie, b.tie));

  const blocks: { kind: HandoffMaterialKind; items: readonly HandoffMaterial[] }[] = [];
  const seen = new Set<string>();
  const corrections = new Set<string>();
  // Serialize each selected block once. Byte counts and unrounded calibrated
  // costs are additive. A real tokenizer still sees the exact joined text.
  const calibration = calibrationOf(target, encoder);
  const scale = calibration ? calibrationScale : 1;
  const cost = (text: string) => calibration ? scaledTokens(text, calibration) : Buffer.byteLength(text);
  const prefix = carryTitle + '[';
  const parts: string[] = [];
  let total = cost(prefix + ']');
  let materialTokens = 0;
  let mandatoryTokens = 0;
  let historyBytes = 0;
  for (const { candidate, key } of ordered) {
    const { kind, sources } = candidate;
    const correctionTopic = kind === 'correction' ? candidate.correctionTopic ?? key : undefined;
    if ('reason' in candidate) {
      if (kind === 'constraint' || kind === 'correction') return { ok: false as const, code: 'INVALID_ARGUMENT' as const,
        reason: candidate.reason, sources };
      omit(candidate, candidate.reason);
      continue;
    }
    if (kind === 'tool') {
      omit(candidate, 'notTransferable');
      continue;
    }
    if (seen.has(key)) {
      omit(candidate, 'duplicate');
      continue;
    }
    if (correctionTopic !== undefined && corrections.has(correctionTopic)) {
      omit(candidate, 'superseded');
      continue;
    }
    const block = { kind, items: candidate.items };
    const required = kind === 'correction' || kind === 'constraint';
    const part = (parts.length ? ',' : '') + canonicalJson(block);
    const bytes = Buffer.byteLength(part);
    if (!required && historyBytes + bytes > optionalBytes) {
      omit(candidate, 'capacity');
      continue;
    }
    const next = total + cost(part);
    const nextTokens = encoder ? count(prefix + parts.join('') + part + ']') : Math.ceil(next / scale);
    if (nextTokens > remaining || (!required && nextTokens - mandatoryTokens > optionalUnits)) {
      if (required) {
        return { ok: false as const, code: 'HANDOFF_INPUT_TOO_LARGE' as const, neededTokens: reserved + nextTokens,
          availableTokens: contextTokens, sources };
      }
      omit(candidate, 'capacity');
      continue;
    }
    blocks.push(block);
    seen.add(key);
    if (correctionTopic !== undefined) corrections.add(correctionTopic);
    parts.push(part);
    total = next;
    materialTokens = nextTokens;
    if (required) mandatoryTokens = nextTokens;
    else historyBytes += bytes;
  }
  const body = parts.length ? prefix + parts.join('') + ']' : '';
  const material = { mode: 'carry' as const, handoffId, sourceWatermark, configurationDigest, measurement,
    budget: { contextTokens, ...(openingTokens !== undefined && { openingTokens }), settingsTokens, toolsTokens, outputReserveTokens,
      estimateMarginTokens, materialTokens },
    input: { ...clearHandoffInput(input), mode: 'carry' as const, body }, blocks, omissions };
  return { ok: true as const, ...material, digest: createHash('sha256').update(canonicalJson(material)).digest('hex') };
}
