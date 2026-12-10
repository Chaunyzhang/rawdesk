import type { ExecutionScope, InstanceAddress, RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import { expect } from 'vitest';

export interface LiveRoundResult {
  messageId: string;
  id: string;
  reply: string;
  attempt: { tree: { launchId: string }; binding: { round: { occupancyGeneration: number } } };
  handle: { vendorSessionId: string; vendorConnectionGeneration: number };
}

export interface LiveReplyEntry {
  kind: string;
  body: string;
  round: { attemptId: string; occupancyGeneration: number; role: RoleAddress };
}

export interface LiveNodes {
  world: WorldAddress;
  executor: InstanceAddress;
  w: { instanceRoot: string; address: InstanceAddress };
  x: { instanceRoot: string; address: InstanceAddress };
  rows(domain: string): { id: string; version: number; value: Record<string, any> }[];
  row(domain: string, id: string): Record<string, any>;
  cli<T = any>(words: string[], target: object, params: object, options?: { commandId?: string; expectedVersion?: number }): Promise<T>;
  until<T>(assert: () => T | Promise<T>, timeout?: number, interval?: number): Promise<T>;
  status(role: RoleAddress, handoffId?: string): Promise<{ summaryHandoff?: Record<string, any> }>;
  registerAccount(driver: 'codex' | 'claude' | 'agy', execution?: InstanceAddress): Promise<string>;
  spawn(accountRef: string, driver: 'codex' | 'claude' | 'agy', execution?: InstanceAddress, displayName?: string): Promise<RoleAddress>;
  send(role: RoleAddress, body: string, messageId?: string): Promise<string>;
  replies(role: RoleAddress): LiveReplyEntry[];
  round(role: RoleAddress, body: string): Promise<LiveRoundResult>;
  events(driver: 'codex' | 'claude' | 'agy'): Record<string, any>[];
  vendorDir(site: { home?: string; instanceRoot: string }, driver: 'codex' | 'claude' | 'agy'): string;
  mode(driver: 'codex' | 'claude' | 'agy', value: string): void;
  release(driver: 'codex' | 'claude' | 'agy'): void;
  launchRecord(launchId: string): Record<string, any> | undefined;
}

const load = (p: string) => import(new URL('../../../../' + p, import.meta.url).href);

export async function loadG18LiveHelpers() {
  const [deliv, acc, handoff, fixt, liveMod] = await Promise.all([
    'packages/domains/conversations/src/delivery.ts',
    'packages/domains/occupancy/src/accounts.ts',
    'packages/domains/occupancy/src/handoff-input.ts',
    'apps/engine/test/stage-2/task-4/fixture.ts',
    'apps/engine/test/slice-3g-18/live.ts',
  ].map(load));
  return {
    roundDeliveryRef: deliv.roundDeliveryRef as (messageId: string, role: RoleAddress) => { domain: string; id: string },
    accountBindingRef: acc.accountBindingRef as (role: RoleAddress, scope: ExecutionScope) => { domain: string; id: string },
    summaryTitle: handoff.summaryTitle as string,
    business: fixt.business as (id: string) => ExecutionScope,
    live: liveMod.live as (proof: (nodes: LiveNodes) => Promise<void>, timeoutMs?: number) => Promise<void>,
  };
}

export function assertThreeWayLedgerZeroDiff(
  rows: (domain: string) => { id: string; value: Record<string, any> }[],
  roleId: string,
  expectedRoundCount: number,
) {
  const reservations = rows('budget.reservation').filter(r => r.value.permit?.binding?.round?.role?.roleId === roleId);
  expect(reservations).toHaveLength(expectedRoundCount);
  for (const res of reservations) expect(res.value.state).toBe('settled');

  const consumptionIds = new Set(reservations.map(r => r.value.permit.consumptionId as string));
  const permitUses = rows('budget.permitUse').filter(r => consumptionIds.has(r.value.consumptionId));
  expect(permitUses).toHaveLength(expectedRoundCount);
  expect(new Set(permitUses.map(p => p.value.permitId)).size).toBe(expectedRoundCount);

  // Reconcile EVERY settled budget.posting across the entire world against EVERY budget.ledger bucket (zero diff).
  const allPostings = rows('budget.posting');
  expect(allPostings.length).toBeGreaterThanOrEqual(expectedRoundCount);
  const postedByLedger = new Map<string, number>();
  for (const p of allPostings) {
    const k = JSON.stringify(p.value.scope);
    postedByLedger.set(k, (postedByLedger.get(k) ?? 0) + Number(p.value.amount));
  }
  const ledgers = rows('budget.ledger');
  for (const [k, sum] of postedByLedger) {
    const ledger = ledgers.find(l => JSON.stringify(l.value.scope) === k)?.value;
    expect(ledger).toBeDefined();
    expect(ledger!.reserved).toBe(0);
    expect(ledger!.used).toBe(sum);
  }
}
