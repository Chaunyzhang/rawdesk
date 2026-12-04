import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { roundReportRef } from '@rawdesk/command-runtime/managed-action';
import { localFailure } from '@rawdesk/device-transport/local';
import { waitingHookCard, type ManagedToolLedger, type ManagedToolSource, type ToolObservation } from '@rawdesk/system-integrations/git/managed-tools';

export async function managedToolAdmission(db: DatabaseSync, ledger: ManagedToolLedger, method: 'prior' | 'admit',
  source: ManagedToolSource, beforeWait: ToolObservation | undefined, observePinned: () => Promise<ManagedToolSource | null | undefined>,
  applyVendorRule: () => void) {
  const { actionId } = source.binding;
  const legacyObservation = !source.observed.observedBaseSha;
  async function admit() {
    // Earlier supervisors can already observe a pinned base on request,
    // but their unpinned observation does not include the observed SHA.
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
  const result = method === 'prior' ? { card: await ledger.prior(actionId) } : await admit();
  if (legacyObservation && source.binding.request.kind === 'vendor' && 'card' in result && result.card?.action.binding.target.baseSha) {
    const row = db.prepare("SELECT value_json ->> '$.firstBindingDigest' AS digest FROM current_rows WHERE domain='approvals.approval' AND id=?")
      .get('approval/' + actionId);
    return { ...result, card: waitingHookCard(result.card, row?.digest) };
  }
  return result;
}
