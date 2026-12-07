import type { OwnerChallenge, SignedProof } from '@rawdesk/contracts/owner';

export type OwnerConfirmation = SignedProof | 'cancelled';

// Implemented by the native addon in the trusted desktop main process. Compare the
// displayed operation digest to challenge.request.operationDigest before signing.
export interface OwnerControlPort {
  confirmAndSign(challenge: OwnerChallenge, operationDigest: string): Promise<OwnerConfirmation>;
}
