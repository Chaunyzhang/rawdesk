import type { AgentModel, AgentPermissionMode } from '@rawdesk/contracts/harness';

type Fields = Record<string, unknown>;
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;

// The models field of an ACP session/new, session/resume or session/load reply.
// agy names the thinking level inside the model id, so each model has no separate efforts.
// Only a new session's currentModelId is the Agent's default; a restored session reports its own last choice.
export function agyModelTable(models: unknown, newSession: boolean): AgentModel[] | undefined {
  const state = object(models);
  if (!state || !Array.isArray(state.availableModels)) return;
  const table = new Map<string, AgentModel>();
  for (const item of state.availableModels) {
    const row = object(item);
    const model = text(row?.modelId);
    if (!model || table.has(model)) continue;
    const displayName = text(row!.name);
    table.set(model, { model, efforts: [], ...(displayName && { displayName }),
      ...(typeof row!.description === 'string' && { description: row!.description }) });
  }
  if (!table.size) return;
  const current = newSession ? text(state.currentModelId) : undefined;
  if (current && table.has(current)) table.get(current)!.isDefault = true;
  return [...table.values()];
}

// ACP wire modes with evidence that edits and commands still go through session/request_permission
// (or plan mode, which does not execute). Accept edits and Auto remain withheld until measured against
// the owner's irreversible list. Full Access runs on ACP default mode with --dangerously-skip-permissions
// (see docs/architecture/EXTERNAL_SERVICES.md).
const verifiedAgyAcpModes: Record<string, { asks: boolean }> = {
  default: { asks: true },
  plan: { asks: true },
};

export const agyFullAccessMode: AgentPermissionMode = {
  mode: 'full-access',
  displayName: 'Full Access',
  description: '这一档下 Antigravity 自己执行的命令不经审批',
  asks: false,
  isDefault: true,
};

export function isAllowedAgyMode(mode: string): boolean {
  return mode === agyFullAccessMode.mode || Object.hasOwn(verifiedAgyAcpModes, mode);
}

export function agyAsksOwner(mode: string | undefined): boolean {
  return mode !== undefined && mode !== agyFullAccessMode.mode && verifiedAgyAcpModes[mode]?.asks !== false;
}

export function agyAcpMode(mode: string | undefined): string {
  return mode === undefined || mode === agyFullAccessMode.mode ? 'default' : mode;
}

export function agyAcpModes(modes: unknown): string[] {
  const state = object(modes);
  if (!state || !Array.isArray(state.availableModes)) return [];
  const allowed = new Set<string>();
  for (const item of state.availableModes) {
    const mode = text(object(item)?.id);
    if (mode && Object.hasOwn(verifiedAgyAcpModes, mode)) allowed.add(mode);
  }
  return [...allowed];
}

// The modes field of an ACP session/new, session/resume or session/load reply: agy's verified ACP modes
// plus RawDesk's Full Access mode (isDefault: true), matching the launch default when no mode is chosen.
export function agyModeTable(modes: unknown, _newSession = true): AgentPermissionMode[] | undefined {
  const state = object(modes);
  if (!state || !Array.isArray(state.availableModes)) return;
  const table = new Map<string, AgentPermissionMode>();
  for (const item of state.availableModes) {
    const row = object(item);
    const mode = text(row?.id);
    if (!mode || !Object.hasOwn(verifiedAgyAcpModes, mode) || table.has(mode)) continue;
    const displayName = text(row!.name);
    table.set(mode, { mode, asks: verifiedAgyAcpModes[mode]!.asks, ...(displayName && { displayName }),
      ...(typeof row!.description === 'string' && { description: row!.description }) });
  }
  if (!table.size) return;
  if (table.has('default')) table.set(agyFullAccessMode.mode, { ...agyFullAccessMode });
  return [...table.values()];
}
