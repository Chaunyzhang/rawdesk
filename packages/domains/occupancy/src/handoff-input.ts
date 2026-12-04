import { createHash } from 'node:crypto';
import { canonicalJson, type RoleAddress } from '@rawdesk/contracts/base';
import type { Source } from '@rawdesk/contracts/original';
import type { ArtifactVersionRef, ResolvedWorkspace } from '@rawdesk/contracts/work';

export type HandoffSource =
  | ({ kind: 'original' } & Source)
  | ({ kind: 'round'; role: RoleAddress; attemptId: string } & Source)
  | { kind: 'artifact'; ref: ArtifactVersionRef }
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
type Block = { kind: HandoffMaterialKind; sources: readonly HandoffSource[] };
export type HandoffCandidate = Block & (
  | { items: readonly HandoffMaterial[]; sequence: number }
  | { reason: 'unavailable' | 'notTransferable' }
);
type Omission = Block & { reason: 'unavailable' | 'notTransferable' | 'superseded' | 'duplicate' | 'capacity' };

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

function carryText(blocks: readonly { kind: HandoffMaterialKind; items: readonly HandoffMaterial[] }[]) {
  return blocks.length ? '交接材料（历史审批引用不授予权限）\n' + canonicalJson(blocks) : '';
}

export function carryHandoffInput({ handoffId, sourceWatermark, target, input, candidates }: Carry, encoder?: HandoffEncoder) {
  const count = (text: string) => encoder ? encoder.count(text) : Buffer.byteLength(text, 'utf8');
  const { configurationDigest, contextTokens, outputReserveTokens, toolDescriptions } = target;
  const settingsTokens = count(input.settings);
  const toolsTokens = count(toolDescriptions);
  const estimateMarginTokens = encoder ? 0 : target.estimateMarginTokens;
  const reserved = settingsTokens + toolsTokens + outputReserveTokens + estimateMarginTokens;
  const remaining = contextTokens - reserved;
  if (remaining < 0) return { ok: false as const, code: 'HANDOFF_INPUT_TOO_LARGE' as const, neededTokens: reserved,
    availableTokens: contextTokens, sources: [] };
  const measurement = encoder
    ? { kind: 'encoder' as const, version: encoder.version }
    : { kind: 'estimate' as const, version: 'utf8-bytes-v1', risk: 'targetTokenizerUnknown' as const };
  const omissions: Omission[] = [];
  const ordered = candidates.map(candidate => ({ candidate, key: canonicalJson(candidate.sources),
    sequence: 'sequence' in candidate ? candidate.sequence : -1 }));
  ordered.sort((a, b) => order[a.candidate.kind] - order[b.candidate.kind] || b.sequence - a.sequence ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) ||
    (a.candidate.kind < b.candidate.kind ? -1 : a.candidate.kind > b.candidate.kind ? 1 : 0));

  const blocks: { kind: HandoffMaterialKind; items: readonly HandoffMaterial[] }[] = [];
  const seen = new Set<string>();
  let correction = false;
  let body = '';
  let materialTokens = 0;
  for (const { candidate, key } of ordered) {
    const { kind, sources } = candidate;
    if ('reason' in candidate) {
      if (kind === 'constraint') return { ok: false as const, code: 'EXTERNAL_UNAVAILABLE' as const, sources };
      omissions.push({ kind, sources, reason: candidate.reason });
      continue;
    }
    if (seen.has(key)) {
      omissions.push({ kind, sources, reason: 'duplicate' });
      continue;
    }
    if (kind === 'correction' && correction) {
      omissions.push({ kind, sources, reason: 'superseded' });
      continue;
    }
    seen.add(key);
    const block = { kind, items: candidate.items };
    const next = carryText([...blocks, block]);
    const nextTokens = count(next);
    if (nextTokens > remaining) {
      if (kind === 'correction' || kind === 'constraint') {
        return { ok: false as const, code: 'HANDOFF_INPUT_TOO_LARGE' as const, neededTokens: reserved + nextTokens,
          availableTokens: contextTokens, sources };
      }
      omissions.push({ kind, sources, reason: 'capacity' });
      continue;
    }
    blocks.push(block);
    if (kind === 'correction') correction = true;
    body = next;
    materialTokens = nextTokens;
  }
  const material = { mode: 'carry' as const, handoffId, sourceWatermark, configurationDigest, measurement,
    budget: { contextTokens, settingsTokens, toolsTokens, outputReserveTokens, estimateMarginTokens, materialTokens },
    input: { ...clearHandoffInput(input), mode: 'carry' as const, body }, blocks, omissions };
  return { ok: true as const, ...material, digest: createHash('sha256').update(canonicalJson(material)).digest('hex') };
}
