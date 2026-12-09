import type { AgentModel } from '@rawdesk/contracts/harness';

type Fields = Record<string, unknown>;
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;

// One model/list item. Hidden models are left out of the picker list, as in the official client.
export function codexModel(item: unknown): AgentModel | undefined {
  const row = object(item);
  const model = text(row?.model);
  if (!row || !model || row.hidden === true) return;
  const efforts = Array.isArray(row.supportedReasoningEfforts)
    ? [...new Set(row.supportedReasoningEfforts.map(option => text(object(option)?.reasoningEffort)).filter(effort => effort !== undefined))]
    : [];
  const id = text(row.id), displayName = text(row.displayName), defaultEffort = text(row.defaultReasoningEffort);
  return { model, efforts, ...(id && id !== model && { aliases: [id] }), ...(displayName && { displayName }),
    ...(defaultEffort && { defaultEffort }), ...(typeof row.isDefault === 'boolean' && { isDefault: row.isDefault }),
    ...(typeof row.description === 'string' && { description: row.description }) };
}

// Pages through model/list until the server returns no cursor. A repeated cursor is a protocol error.
export async function listCodexModels(request: (method: string, params: Fields) => Promise<{ result: Fields }>) {
  const models = new Map<string, AgentModel>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const { result } = await request('model/list', cursor ? { cursor } : {});
    if (!Array.isArray(result.data)) throw Error('Codex model/list returned no data');
    for (const item of result.data) {
      const model = codexModel(item);
      if (model && !models.has(model.model)) models.set(model.model, model);
    }
    cursor = text(result.nextCursor);
    if (cursor && seen.has(cursor)) throw Error('Codex model/list repeated a cursor');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return [...models.values()];
}
