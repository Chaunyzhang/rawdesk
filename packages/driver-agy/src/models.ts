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

// Only modes with evidence that edits and commands still go through session/request_permission
// (or plan mode, which does not execute). Accept edits and Auto are withheld until measured
// against the owner's irreversible list (see docs/architecture/EXTERNAL_SERVICES.md).
const verifiedAgyModes: Record<string, { asks: boolean }> = {
  default: { asks: true },
  plan: { asks: true },
};

export function isAllowedAgyMode(mode: string): boolean {
  return Object.hasOwn(verifiedAgyModes, mode);
}

export function agyAsksOwner(mode: string | undefined): boolean {
  return mode !== undefined && Object.hasOwn(verifiedAgyModes, mode) && verifiedAgyModes[mode]!.asks;
}

// The modes field of an ACP session/new, session/resume or session/load reply: agy's own permission modes.
// Only verified modes are exposed; their asks flag comes from verifiedAgyModes, never assumed for unknown modes.
// Only a new session's currentModeId is the mode agy starts in.
export function agyModeTable(modes: unknown, newSession: boolean): AgentPermissionMode[] | undefined {
  const state = object(modes);
  if (!state || !Array.isArray(state.availableModes)) return;
  const table = new Map<string, AgentPermissionMode>();
  for (const item of state.availableModes) {
    const row = object(item);
    const mode = text(row?.id);
    if (!mode || !isAllowedAgyMode(mode) || table.has(mode)) continue;
    const displayName = text(row!.name);
    table.set(mode, { mode, asks: verifiedAgyModes[mode]!.asks, ...(displayName && { displayName }),
      ...(typeof row!.description === 'string' && { description: row!.description }) });
  }
  if (!table.size) return;
  const current = newSession ? text(state.currentModeId) : undefined;
  if (current && table.has(current)) table.get(current)!.isDefault = true;
  return [...table.values()];
}
