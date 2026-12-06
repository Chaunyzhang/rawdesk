import { dirname } from 'node:path';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import { deliveryTiming } from '@rawdesk/diagnostics/delivery-timing';
import type { OpenRound } from '@rawdesk/contracts/harness';

export function markHostOpen(message: { method?: string; checkpoint?: string; open?: Pick<OpenRound, 'permit'> & Partial<Pick<OpenRound, 'inputs'>> }) {
  if (message?.method !== 'open' || typeof message.checkpoint !== 'string' || !Array.isArray(message.open?.inputs)) return;
  const at = controlClockMs();
  const timing = deliveryTiming(dirname(dirname(dirname(message.checkpoint))));
  const round = message.open.permit?.binding?.round;
  if (!timing || !round?.role) return;
  timing(round.role.companyId, message.open.inputs.flatMap(input => input && typeof input === 'object' && 'messageId' in input ? [input.messageId] : []),
    'hostReceived', at, round.attemptId);
}
