import type { AgentModel } from '@rawdesk/contracts/harness';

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
