import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { roundReportRef, type ChildDenial } from '@rawdesk/command-runtime/managed-action';
import { localFailure } from '@rawdesk/device-transport/local';
import { type ManagedToolLedger, type ManagedToolSource, type ToolObservation } from '@rawdesk/system-integrations/git/managed-tools';

export async function managedToolAdmission(db: DatabaseSync, ledger: ManagedToolLedger, method: 'prior' | 'admit',
  source: ManagedToolSource, beforeWait: ToolObservation | undefined, observePinned: () => Promise<ManagedToolSource | null | undefined>,
  applyVendorRule: () => void, denial: () => ChildDenial | undefined = () => undefined) {
  const { actionId } = source.binding;
  async function admit() {
    // A call that may no longer run is refused before any rule can open a card for it.
    const reason = denial();
    if (reason) return { kind: 'denied' as const, reason };
    const { observed } = source;
    if (observed.target.kind === 'pullRequestMerge' && !observed.target.baseSha && !observed.observedBaseSha) {
      const draft = roundReportRef(source.round.attemptId, observed.operation, observed.target);
      const pin = db.prepare(`SELECT 1 FROM current_rows WHERE
        (domain=? AND id=? AND value_json ->> '$.params.target.baseSha' IS NOT NULL)
        OR (domain='approvals.action' AND id=? AND value_json ->> '$.binding.target.baseSha' IS NOT NULL)`)
        .get(draft.domain, draft.id, actionId);
      if (pin) {
        const fresh = await observePinned();
        if (!fresh || fresh.observed.target.kind !== 'pullRequestMerge' || !fresh.observed.target.baseSha) throw localFailure('WRITE_CONFLICT');
        const { baseSha, ...target } = fresh.observed.target;
        const { baseSha: _base, ...parameters } = fresh.observed.parameters;
        if (!isDeepStrictEqual(observed.target, target) || !isDeepStrictEqual(observed.parameters, parameters))
          throw localFailure('WRITE_CONFLICT');
        source.observed = { ...observed, observedBaseSha: baseSha };
      }
    }
    applyVendorRule();
    return ledger.admit(actionId, source.observed, beforeWait);
  }
  return method === 'prior' ? { card: await ledger.prior(actionId) } : await admit();
}
