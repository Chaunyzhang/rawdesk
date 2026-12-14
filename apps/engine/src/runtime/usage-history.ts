import type { DatabaseSync } from 'node:sqlite';
import type { ReadUsageHistoryParams } from '@rawdesk/contracts/accounting';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { readUsagePages, usageDay } from '@rawdesk/budget/history';
import { chargeModelId, type Evidence } from '@rawdesk/budget/prices';
import type { StoredReservation } from '@rawdesk/budget/reserve';
import { priceTableRef } from '@rawdesk/command-runtime/pricing-ports';
import { snapshotRow, type WorldSnapshot } from '@rawdesk/sqlite-store/read-worker';
import { watermark } from '@rawdesk/sqlite-store/world-db';

const columns = 'r.domain,r.id,r.version,r.value_json,r.commit_sequence';
type Rows = WorldSnapshot['rows'];

// The final reader holds one read transaction across pages. Only reservation
// start time is filtered, as later repricing can still affect these rounds.
function* usagePages(db: DatabaseSync, worldId: string, params: ReadUsageHistoryParams) {
  const selected = db.prepare(`SELECT ${columns} FROM current_rows r WHERE r.domain='budget.reservation'
    AND r.value_json->>'$.permit.binding.round.role.worldId'=$world
    AND ($start IS NULL OR r.value_json->>'$.basis.observedAtMs'>=$start)
    AND ($end IS NULL OR r.value_json->>'$.basis.observedAtMs'<$end)`);
  // Source ids are [consumptionId,sourceId]. Seek the primary-key interval
  // between the ',' separator and its immediate successor '-' for each id.
  const heads = db.prepare(`SELECT ${columns} FROM json_each(?) p CROSS JOIN current_rows r
    ON r.domain='budget.usageSource' AND r.id>=p.value||',' AND r.id<p.value||'-'
    ORDER BY r.commit_sequence,r.id`);
  const lookup = db.prepare(`SELECT ${columns} FROM json_each(?) ids CROSS JOIN current_rows r
    ON r.domain=? AND r.id=ids.value`);
  function load(rows: Rows, domain: string, ids: Set<string>) {
    if (ids.size) for (const raw of lookup.iterate(JSON.stringify([...ids]), domain)) rows.push(snapshotRow(raw));
  }
  function complete(rows: Rows) {
    const reservations = new Map<string, StoredReservation>();
    const prefixes: string[] = [];
    for (const { row } of rows) {
      const reservation = row.value as StoredReservation;
      const id = reservation.permit.consumptionId;
      prefixes.push(JSON.stringify([id]).slice(0, -1));
      // Day totals use the reservation's own net amount. Only per-model
      // details require charge rows and rates for cache savings.
      if (usageDay(params, reservation.basis.observedAtMs) === undefined) reservations.set(id, reservation);
    }
    const evidenceIds = new Set<string>();
    const start = rows.length;
    for (const raw of heads.iterate(JSON.stringify(prefixes))) {
      const head = snapshotRow(raw);
      rows.push(head);
      // The original meter owns child attribution through repeated repricing.
      evidenceIds.add(head.ref.id);
      evidenceIds.add(head.row.value.evidenceId as string);
    }
    const end = rows.length;
    load(rows, 'budget.usage', evidenceIds);
    if (!reservations.size) return rows;
    const evidence = new Map(rows.slice(end).map(({ ref, row }) => [ref.id, row.value]));
    const charges = new Set<string>(), tables = new Set<string>();
    for (let i = start; i < end; i++) {
      const head = rows[i]!;
      const quote = evidence.get(head.row.value.evidenceId as string);
      if (!quote) continue;
      const { reading, pricingVersion, pricedModel } = quote as Evidence;
      const reservation = reservations.get(reading.consumptionId);
      if (!reservation) continue;
      const inclusion = quote.parentInclusion ?? evidence.get(head.ref.id)?.parentInclusion;
      charges.add(chargeModelId(reading, inclusion === 'independent'));
      const { vendor, currency } = reservation;
      if (vendor && pricingVersion !== undefined && pricedModel !== undefined)
        tables.add(priceTableRef({ vendor, currency, version: pricingVersion }).id);
    }
    load(rows, 'budget.modelUsage', charges);
    load(rows, 'budget.priceTable', tables);
    return rows;
  }
  let page: Rows = [];
  for (const raw of selected.iterate({ $world: worldId, $start: params.fromMs ?? null, $end: params.untilMs ?? null })) {
    page.push(snapshotRow(raw));
    if (page.length === 256) {
      yield complete(page);
      page = [];
    }
  }
  if (page.length) yield complete(page);
}

export function usageHistoryView(db: DatabaseSync, world: WorldAddress, params: ReadUsageHistoryParams) {
  return readUsagePages(world, params, watermark(db), usagePages(db, world.worldId, params));
}
