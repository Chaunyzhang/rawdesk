import { waitingHookCard, type ManagedToolLedger } from '@rawdesk/system-integrations/git/managed-tools';

type Gate = Awaited<ReturnType<ManagedToolLedger['admit']>>;

type ApprovalCard = Extract<Gate, { kind: 'card' }>['card'];

export async function hookGate(call: { card?: ApprovalCard; pinBase: boolean },
  prior: () => Promise<ApprovalCard | undefined>, admit: () => Promise<Gate>): Promise<Gate> {
  const previous = call.card;
  const terminal = previous && await prior();
  const gate = terminal ? { kind: 'card' as const, card: terminal } : await admit();
  if (gate.kind !== 'card') return gate;
  call.pinBase ||= gate.card.action.binding.target.baseSha !== undefined;
  call.card = waitingHookCard(gate.card, previous?.action.bindingDigest);
  return { kind: 'card', card: call.card };
}
